#!/usr/bin/env node
'use strict';

// Zorofin doctor: looks at a Jellyfin server from the outside and reports, as
// JSON, how far its Zorofin setup has got and what the next step is. Written
// for setup scripts and AI assistants, so they read the state instead of
// guessing it. It only sends GET requests and changes nothing.
//
//   node src/doctor.js --jellyfin http://localhost:8096
//   docker run --rm --network host ghcr.io/zoraz01/zorofin-companion doctor
//   docker exec zorofin-companion node src/doctor.js
//
// With a Jellyfin API key (JELLYFIN_API_KEY, or ZOROFIN_JELLYFIN_API_KEY[_FILE]
// inside the companion) it also reads which features are on and adds "fit":
// what Zorofin would add to this server and where it would add little.

const fs = require('node:fs');

const MIN_JELLYFIN = [12, 2];
const MANIFEST_URL = 'https://raw.githubusercontent.com/Zoraz01/jellyfin-plugin-zorofin/main/manifest.json';
const IMAGE = 'ghcr.io/zoraz01/zorofin-companion:latest';
const GUIDE = 'https://zorofin.app/ai-setup.txt';
// Jellyfin plugins Zorofin builds on, and ones it can stand in for (setup guide,
// "Replacing other Jellyfin plugins").
const PREREQUISITES = ['TheTVDB', 'TheSportsDB', 'Open Subtitles', 'Intro Skipper'];
const REPLACEABLE = {
  'Home Screen Sections': 'Zorofin Home rows',
  'Media Bar': 'the Zorofin Home banner (not Media Bar\'s trailers)',
  'Playback Reporting': 'Zorofin activity and play history (import tool included)',
  'Jellyfin Enhanced': 'Zorofin Requests and Seerr upkeep (not its calendar, downloads page, pause screen or ratings)',
  'JavaScript Injector': 'the Zorofin look and player on the web',
};
const COMPANION_FEATURES = ['notifications', 'liveTvGuide', 'liveTvSource', 'liveTvStreams', 'sportsEvents', 'recommendations', 'pickTogether', 'webUi'];

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) continue;
    options[match[1]] = match[2] !== undefined ? match[2] : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true');
  }
  return options;
}

function base(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function versionAtLeast(version, [major, minor]) {
  const parts = String(version || '').split('.').map(part => Number.parseInt(part, 10));
  if (!Number.isFinite(parts[0])) return false;
  return parts[0] > major || (parts[0] === major && (parts[1] || 0) >= minor);
}

// One GET. Never throws: a refused connection or timeout comes back as status 0.
async function get(fetchImpl, url, headers = {}, timeoutMs = 5000) {
  try {
    const response = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    let json = null;
    if (response.status === 200) {
      try { json = await response.json(); } catch { json = null; }
    }
    return { status: response.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

function nextStep(report) {
  const { jellyfin, plugin, companion } = report;
  switch (report.phase) {
    case 'no-jellyfin':
      return `No Jellyfin server answered at ${jellyfin.url}. If it runs elsewhere, pass --jellyfin <address>. If there is no server yet, install one first (YAMS, https://yams.media, with Jellyfin is the recommended base), then run the doctor again.`;
    case 'jellyfin-too-old':
      return `Jellyfin ${jellyfin.version} is older than ${MIN_JELLYFIN.join('.')}, which the Zorofin plugin needs. Update Jellyfin, or use the Zorofin apps without the plugin.`;
    case 'install-plugin':
      return `Install the Zorofin plugin: Jellyfin Dashboard, Plugins, Repositories, add ${MANIFEST_URL}, install "Zorofin" from the Catalog, then restart Jellyfin once.`;
    case 'run-companion':
      return `The plugin is installed. Features that need the companion (${COMPANION_FEATURES.join(', ')}) need its container: image ${IMAGE}, port 9310, data on /data. No companion answered at ${companion.url}; pass --companion <address> if it runs elsewhere. Skip this if only plugin features are wanted.`;
    case 'connect':
      return `Plugin and companion are both running, and no companion feature is on. Open the Jellyfin Dashboard, Plugins, Zorofin, Connect. If the companion chip does not say Connected, enter the companion address (${companion.url} as Jellyfin reaches it) and the bridge secret from the companion's data folder (bridge-secret), then Save and Test. If it says Connected, switch on the wanted features in the other tabs.`;
    case 'enable-features':
      return 'Everything is installed and connected. Switch on the wanted features on the Zorofin page of the Jellyfin Dashboard; each has a Test button.';
    case 'check-dashboard':
      return `Plugin${companion.reachable ? ' and companion are' : ' is'} installed. Whether they are connected and which features are on can't be read without a Jellyfin API key: set JELLYFIN_API_KEY and run again, or open Dashboard, Plugins, Zorofin, Overview.`;
    default:
      return `Set up: ${Object.keys(plugin.features || {}).join(', ')}. Add more on the Zorofin page of the Jellyfin Dashboard.`;
  }
}

function fit(facts) {
  const adds = [];
  const limits = [];
  if (!facts.jellyfinSupported) limits.push('This Jellyfin version is too old for the Zorofin plugin; only the apps would work until it is updated.');
  if (facts.seerr) adds.push('Seerr is running, so viewers could browse, request and follow requests inside the Zorofin apps, with "ready to watch" alerts.');
  else limits.push('No Seerr found: Requests, alerts and "Recommended to request" need it.');
  const arr = [facts.radarr && 'Radarr', facts.sonarr && 'Sonarr'].filter(Boolean);
  if (arr.length) adds.push(`${arr.join(' and ')} ${arr.length > 1 ? 'are' : 'is'} running, so requests could show download progress, and the web could get a Calendar of upcoming releases and a Downloads view.`);
  else if (facts.seerr) limits.push('No Radarr or Sonarr found at the usual addresses: Requests would work without download progress. Pass --radarr and --sonarr if they run elsewhere.');
  if (facts.liveTvChannels > 0) adds.push(`Live TV has ${facts.liveTvChannels} channels, so the Sports row, live scores, Your teams and the improved guide apply.`);
  else if (facts.liveTvChannels === 0) limits.push('No Live TV channels: the Sports row, scores and guide improvements would not show anything.');
  if (facts.users > 1) adds.push(`${facts.users} accounts: profiles, Pick Together and Popular this week are built for a shared server.`);
  else if (facts.users === 1) limits.push('One account: Pick Together, Popular this week and announcements add little for a single viewer.');
  for (const name of facts.replaceable) adds.push(`${name} is installed; Zorofin can stand in for it with ${REPLACEABLE[name]}.`);
  if (facts.missingPrerequisites.length) limits.push(`Not installed yet, and Zorofin builds on them: ${facts.missingPrerequisites.join(', ')}.`);
  if (facts.customCss) limits.push('Jellyfin has custom CSS. The Zorofin web look replaces a theme, so the two should not both be on.');
  return {
    adds,
    limits,
    facts: {
      users: facts.users,
      liveTvChannels: facts.liveTvChannels,
      seerr: facts.seerr,
      radarr: facts.radarr,
      sonarr: facts.sonarr,
      clientApps: facts.clientApps,
      installedPlugins: facts.installedPlugins,
    },
    note: 'The Zorofin apps (iPhone, iPad, Apple TV, Fire TV, Roku, LG, Samsung) work with any Jellyfin server whether or not the plugin is installed. clientApps shows what viewers use today.',
  };
}

async function diagnose({ jellyfinUrl, companionUrl, seerrUrl, radarrUrl, sonarrUrl, apiKey, fetchImpl = fetch } = {}) {
  const jellyfin = { url: base(jellyfinUrl) || 'http://localhost:8096', reachable: false, version: null, supported: false };
  const plugin = { installed: null, version: null, features: null };
  const companion = { url: base(companionUrl) || 'http://localhost:9310', reachable: false, version: null, connected: null };
  const seerr = { url: base(seerrUrl) || 'http://localhost:5055', reachable: false, version: null };
  // Radarr and Sonarr answer /ping without a key.
  const radarr = { url: base(radarrUrl) || 'http://localhost:7878', reachable: false };
  const sonarr = { url: base(sonarrUrl) || 'http://localhost:8989', reachable: false };
  const report = { doctor: 1, guide: GUIDE, phase: 'no-jellyfin', next: '', jellyfin, plugin, companion, seerr, radarr, sonarr };
  const auth = apiKey ? { Authorization: `MediaBrowser Token="${apiKey}"` } : {};

  const [info, health, seerrStatus, radarrPing, sonarrPing] = await Promise.all([
    get(fetchImpl, `${jellyfin.url}/System/Info/Public`),
    get(fetchImpl, `${companion.url}/health`),
    get(fetchImpl, `${seerr.url}/api/v1/status`),
    get(fetchImpl, `${radarr.url}/ping`),
    get(fetchImpl, `${sonarr.url}/ping`),
  ]);
  const pong = answer => answer.status === 200 && Boolean(answer.json) && String(answer.json.status || '').toLowerCase() === 'ok';
  radarr.reachable = pong(radarrPing);
  sonarr.reachable = pong(sonarrPing);
  if (health.status === 200 && health.json) {
    companion.reachable = true;
    companion.version = health.json.version || null;
  }
  if (seerrStatus.status === 200 && seerrStatus.json) {
    seerr.reachable = true;
    seerr.version = seerrStatus.json.version || null;
  }
  if (info.status !== 200 || !info.json || !info.json.Version) {
    report.next = nextStep(report);
    return report;
  }
  jellyfin.reachable = true;
  jellyfin.version = info.json.Version;
  jellyfin.supported = versionAtLeast(jellyfin.version, MIN_JELLYFIN);

  // The capability route needs a sign-in, so "not installed" answers 404 and
  // "installed" answers 401 (or 200 with a key).
  const capabilities = await get(fetchImpl, `${jellyfin.url}/Zorofin/Capabilities`, auth);
  if (capabilities.status === 404) plugin.installed = false;
  else if (capabilities.status === 401 || capabilities.status === 403 || capabilities.status === 200) plugin.installed = true;
  if (capabilities.status === 200 && capabilities.json && capabilities.json.features) {
    plugin.features = Object.fromEntries(Object.entries(capabilities.json.features).filter(([, feature]) => feature && feature.enabled).map(([name, feature]) => [name, feature.version]));
    // A companion feature in the manifest proves the link; none proves nothing.
    companion.connected = COMPANION_FEATURES.some(name => name in plugin.features) || null;
  }

  if (apiKey) {
    const [plugins, users, channels, devices, branding] = await Promise.all([
      get(fetchImpl, `${jellyfin.url}/Plugins`, auth),
      get(fetchImpl, `${jellyfin.url}/Users`, auth),
      get(fetchImpl, `${jellyfin.url}/LiveTv/Channels?Limit=1`, auth),
      get(fetchImpl, `${jellyfin.url}/Devices`, auth),
      get(fetchImpl, `${jellyfin.url}/Branding/Configuration`),
    ]);
    if (Array.isArray(plugins.json)) {
      const names = plugins.json.map(item => String(item.Name || ''));
      const zorofin = plugins.json.find(item => item.Name === 'Zorofin');
      if (zorofin) { plugin.installed = true; plugin.version = zorofin.Version || null; }
      const has = wanted => names.some(name => name.toLowerCase().replace(/\s+/g, '') === wanted.toLowerCase().replace(/\s+/g, ''));
      const clientApps = {};
      for (const device of (devices.json && devices.json.Items) || []) {
        const app = String(device.AppName || 'unknown');
        clientApps[app] = (clientApps[app] || 0) + 1;
      }
      report.fit = fit({
        jellyfinSupported: jellyfin.supported,
        seerr: seerr.reachable,
        radarr: radarr.reachable,
        sonarr: sonarr.reachable,
        users: Array.isArray(users.json) ? users.json.length : null,
        liveTvChannels: channels.json && Number.isFinite(channels.json.TotalRecordCount) ? channels.json.TotalRecordCount : null,
        replaceable: Object.keys(REPLACEABLE).filter(has),
        missingPrerequisites: PREREQUISITES.filter(name => !has(name)),
        customCss: Boolean(branding.json && String(branding.json.CustomCss || '').trim()),
        clientApps,
        installedPlugins: names.filter(Boolean).sort(),
      });
    } else {
      report.apiKey = `Jellyfin answered ${plugins.status} to the API key, so "fit" and feature details are left out.`;
    }
  }

  if (!jellyfin.supported) report.phase = 'jellyfin-too-old';
  else if (!plugin.installed) report.phase = 'install-plugin';
  else if (!companion.reachable && companion.connected !== true) report.phase = plugin.features && Object.keys(plugin.features).length ? 'done' : 'run-companion';
  else if (plugin.features === null) report.phase = 'check-dashboard';
  else if (companion.reachable && companion.connected !== true) report.phase = 'connect';
  else if (!Object.keys(plugin.features).length) report.phase = 'enable-features';
  else report.phase = 'done';
  report.next = nextStep(report);
  return report;
}

function readKey(env, readFile) {
  const direct = env.JELLYFIN_API_KEY || env.ZOROFIN_JELLYFIN_API_KEY;
  if (direct) return direct.trim();
  const file = env.JELLYFIN_API_KEY_FILE || env.ZOROFIN_JELLYFIN_API_KEY_FILE;
  if (!file) return '';
  try { return readFile(file, 'utf8').trim(); } catch { return ''; }
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log('Usage: doctor [--jellyfin <url>] [--companion <url>] [--seerr <url>] [--radarr <url>] [--sonarr <url>]\nPrints the Zorofin setup phase of a Jellyfin server as JSON. Read-only.\nSet JELLYFIN_API_KEY to include enabled features and a "fit" report.');
    return;
  }
  const report = await diagnose({
    jellyfinUrl: options.jellyfin || env.ZOROFIN_JELLYFIN_URL,
    companionUrl: options.companion || (env.ZOROFIN_COMPANION_PORT ? `http://127.0.0.1:${env.ZOROFIN_COMPANION_PORT}` : ''),
    seerrUrl: options.seerr || env.ZOROFIN_SEERR_URL,
    radarrUrl: options.radarr,
    sonarrUrl: options.sonarr,
    apiKey: readKey(env, fs.readFileSync),
  });
  console.log(JSON.stringify(report, null, 2));
}

module.exports = { diagnose, fit, parseArgs, versionAtLeast };

if (require.main === module) {
  main().catch(error => {
    console.error(`doctor failed: ${error.message}`);
    process.exit(1);
  });
}
