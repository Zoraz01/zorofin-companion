'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { diagnose, parseArgs, versionAtLeast } = require('../src/doctor');

// A pretend network: routes maps "host/path" to [status, json].
function network(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, headers: options.headers || {} });
    const key = Object.keys(routes).find(route => url.endsWith(route));
    if (!key) throw new Error('connection refused');
    const [status, json] = routes[key];
    return { status, json: async () => json };
  };
  return { fetchImpl, calls };
}

const JELLYFIN = { '8096/System/Info/Public': [200, { Version: '12.4.0' }] };

test('reads options and compares versions', () => {
  assert.deepEqual(parseArgs(['--jellyfin', 'http://a:1', '--seerr=http://b:2', '--help']), { jellyfin: 'http://a:1', seerr: 'http://b:2', help: 'true' });
  assert.equal(versionAtLeast('12.2.0', [12, 2]), true);
  assert.equal(versionAtLeast('13.0', [12, 2]), true);
  assert.equal(versionAtLeast('12.1.9', [12, 2]), false);
  assert.equal(versionAtLeast('', [12, 2]), false);
});

test('no Jellyfin answering is the first phase', async () => {
  const { fetchImpl } = network({});
  const report = await diagnose({ fetchImpl });
  assert.equal(report.phase, 'no-jellyfin');
  assert.match(report.next, /yams\.media/);
  assert.equal(report.jellyfin.reachable, false);
});

test('an old Jellyfin is reported before the plugin', async () => {
  const { fetchImpl } = network({ '8096/System/Info/Public': [200, { Version: '10.9.11' }], '/Zorofin/Capabilities': [404, null] });
  assert.equal((await diagnose({ fetchImpl })).phase, 'jellyfin-too-old');
});

test('404 on the capability route means the plugin is missing', async () => {
  const { fetchImpl } = network({ ...JELLYFIN, '/Zorofin/Capabilities': [404, null] });
  const report = await diagnose({ fetchImpl });
  assert.equal(report.phase, 'install-plugin');
  assert.equal(report.plugin.installed, false);
  assert.match(report.next, /manifest\.json/);
});

test('401 means installed; without a companion the next step is to run it', async () => {
  const { fetchImpl } = network({ ...JELLYFIN, '/Zorofin/Capabilities': [401, null] });
  const report = await diagnose({ fetchImpl });
  assert.equal(report.plugin.installed, true);
  assert.equal(report.phase, 'run-companion');
});

test('without a key, an installed pair is sent to the Dashboard', async () => {
  const { fetchImpl } = network({ ...JELLYFIN, '/Zorofin/Capabilities': [401, null], '9310/health': [200, { status: 'ok', version: '0.4.0' }] });
  const report = await diagnose({ fetchImpl });
  assert.equal(report.phase, 'check-dashboard');
  assert.equal(report.companion.version, '0.4.0');
  assert.equal(report.fit, undefined);
});

test('with a key it tells connected from not connected and lists features', async () => {
  const routes = {
    ...JELLYFIN,
    '9310/health': [200, { status: 'ok', version: '0.4.0' }],
    '/Zorofin/Capabilities': [200, { schemaVersion: 1, features: {} }],
    '/Plugins': [200, [{ Name: 'Zorofin', Version: '0.2.0.0' }]],
    '/Users': [200, [{}, {}]],
    '/LiveTv/Channels?Limit=1': [200, { TotalRecordCount: 0 }],
    '/Devices': [200, { Items: [] }],
    '/Branding/Configuration': [200, {}],
  };
  let { fetchImpl, calls } = network(routes);
  let report = await diagnose({ fetchImpl, apiKey: 'k' });
  assert.equal(report.phase, 'connect');
  assert.equal(calls.find(call => call.url.endsWith('/Plugins')).headers.Authorization, 'MediaBrowser Token="k"');
  assert.equal(calls.find(call => call.url.endsWith('/health')).headers.Authorization, undefined);

  routes['/Zorofin/Capabilities'] = [200, { features: { requests: { version: 2, enabled: true }, pickTogether: { version: 1, enabled: true }, off: { version: 1, enabled: false } } }];
  ({ fetchImpl } = network(routes));
  report = await diagnose({ fetchImpl, apiKey: 'k' });
  assert.equal(report.phase, 'done');
  assert.deepEqual(report.plugin.features, { requests: 2, pickTogether: 1 });
  assert.equal(report.companion.connected, true);
  assert.equal(report.plugin.version, '0.2.0.0');
});

test('plugin features alone count as done when no companion runs', async () => {
  const { fetchImpl } = network({
    ...JELLYFIN,
    '/Zorofin/Capabilities': [200, { features: { homeRows: { version: 2, enabled: true } } }],
    '/Plugins': [401, null],
  });
  const report = await diagnose({ fetchImpl, apiKey: 'k' });
  assert.equal(report.phase, 'done');
  assert.match(report.apiKey, /401/);
});

test('fit gives reasons for and against from what the server has', async () => {
  const { fetchImpl } = network({
    ...JELLYFIN,
    '5055/api/v1/status': [200, { version: '3.0.0' }],
    '/Zorofin/Capabilities': [404, null],
    '/Plugins': [200, [{ Name: 'Jellyfin Enhanced' }, { Name: 'TheTVDB' }, { Name: 'Intro Skipper' }, { Name: 'Trakt' }]],
    '/Users': [200, [{}, {}, {}, {}]],
    '/LiveTv/Channels?Limit=1': [200, { TotalRecordCount: 52 }],
    '/Devices': [200, { Items: [{ AppName: 'Jellyfin Web' }, { AppName: 'Jellyfin Web' }, { AppName: 'Swiftfin' }] }],
    '/Branding/Configuration': [200, { CustomCss: 'body{}' }],
  });
  const { fit, phase } = await diagnose({ fetchImpl, apiKey: 'k' });
  assert.equal(phase, 'install-plugin');
  const adds = fit.adds.join('\n');
  const limits = fit.limits.join('\n');
  assert.match(adds, /Seerr is running/);
  assert.match(adds, /52 channels/);
  assert.match(adds, /4 accounts/);
  assert.match(adds, /Jellyfin Enhanced is installed/);
  assert.match(limits, /TheSportsDB, Open Subtitles/);
  assert.doesNotMatch(limits, /TheTVDB/);
  assert.match(limits, /custom CSS/);
  assert.deepEqual(fit.facts.clientApps, { 'Jellyfin Web': 2, Swiftfin: 1 });

  const lone = network({ ...JELLYFIN, '/Zorofin/Capabilities': [404, null], '/Plugins': [200, []], '/Users': [200, [{}]], '/LiveTv/Channels?Limit=1': [200, { TotalRecordCount: 0 }], '/Devices': [200, { Items: [] }] });
  const small = (await diagnose({ fetchImpl: lone.fetchImpl, apiKey: 'k' })).fit;
  assert.match(small.limits.join('\n'), /No Seerr found/);
  assert.match(small.limits.join('\n'), /No Live TV channels/);
  assert.match(small.limits.join('\n'), /One account/);
  assert.deepEqual(small.adds, []);
});

test('Radarr and Sonarr are found by their ping and feed the fit report', async () => {
  const routes = {
    ...JELLYFIN,
    '8096/Zorofin/Capabilities': [200, { schemaVersion: 1, features: {} }],
    '8096/Plugins': [200, []],
    '8096/Users': [200, [{}, {}]],
    '5055/api/v1/status': [200, { version: '2.7.0' }],
    '7878/ping': [200, { status: 'OK' }],
    'arr.example:9000/ping': [200, { status: 'OK' }],
  };
  const found = await diagnose({ apiKey: 'k', sonarrUrl: 'http://arr.example:9000/', fetchImpl: network(routes).fetchImpl });
  assert.equal(found.radarr.reachable, true);
  assert.equal(found.sonarr.reachable, true);
  assert.equal(found.sonarr.url, 'http://arr.example:9000');
  assert.equal(found.fit.facts.radarr, true);
  assert.ok(found.fit.adds.some(line => line.startsWith('Radarr and Sonarr are running')));

  delete routes['7878/ping'];
  delete routes['arr.example:9000/ping'];
  const missing = await diagnose({ apiKey: 'k', fetchImpl: network(routes).fetchImpl });
  assert.equal(missing.radarr.reachable, false);
  assert.ok(missing.fit.limits.some(line => line.startsWith('No Radarr or Sonarr found')));
});
