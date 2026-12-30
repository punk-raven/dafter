// Tries the old and the new version of an app in a browser and writes down what was seen.
//
// It decides nothing. The knightsaber server compares the two versions and judges. The app is code from
// a pull request, so it runs as a user of its own, who can read neither the order nor the results.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const FORMAT = 1;
const SIZE = { width: 1280, height: 720 };
/// How long a page may take to show what a step or a check looks for.
const PATIENCE_MS = 8_000;
/// How long a page may take to answer at all. One whose script never ends does not.
const ANSWER_MS = 15_000;
const STEP_PAUSE_MS = 700;
const MAX_TEXT = 20_000;
const MAX_LOG = 4_000;
const MAX_FILES = 3;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILE_TEXT = 8_000;
/// The server leaves out a larger one.
const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
const MAX_VIDEOS_BYTES = 36 * 1024 * 1024;
/// Kept free for what the job did before this program, for stopping the app and for uploading.
const OTHER_MINUTES = 5;
const APP_USER = 'proofapp';
const APP_FOLDER = '/srv/knightsaber-proof/app';

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const order = JSON.parse(event.inputs.order);
const { app, items } = order;
const out = process.env.PROOF_OUT;
const deadline = Date.now() + (Number(event.inputs.minutes) - OTHER_MINUTES) * 60_000;
const origin = new URL(app.address).origin;
const videos = join(tmpdir(), `knightsaber-videos-${process.pid}`);
let videoBytes = 0;

const report = {
  format: FORMAT,
  proof: order.proof,
  run: process.env.GITHUB_RUN_ID,
  attempt: process.env.GITHUB_RUN_ATTEMPT,
  base: event.inputs.base,
  head: event.inputs.head,
  out_of_time: false,
  old: null,
  new: null,
  items: Object.fromEntries(items.map((item) => [item.id, { old: [], new: [] }])),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isLate = () => Date.now() >= deadline;

function must(command, ...parameters) {
  const done = spawnSync(command, parameters, { encoding: 'utf8' });
  if (done.status !== 0) {
    throw new Error(`${command} ${parameters[0]} failed: ${done.stderr || done.error}`);
  }
}

// The app ---------------------------------------------------------------------------------------

/// Closes everything that belongs to the proof before any code of the pull request runs.
function separate() {
  for (const folder of [process.env.RUNNER_TEMP, process.env.GITHUB_WORKSPACE, out, videos]) {
    if (folder) chmodSync(folder, 0o700);
  }
  must('sudo', '-n', 'useradd', '--create-home', '--shell', '/bin/bash', APP_USER);
}

class App {
  constructor(source) {
    this.source = source;
    this.log = '';
  }

  /// Both versions run in the same folder, so that no path differs between them.
  place() {
    must('sudo', '-n', 'mkdir', '-p', APP_FOLDER);
    if (app.needs_docker) {
      must('sudo', '-n', 'chown', String(process.getuid()), APP_FOLDER);
      cpSync(this.source, APP_FOLDER, { recursive: true, verbatimSymlinks: true });
      return;
    }
    must('sudo', '-n', 'cp', '-a', `${this.source}/.`, APP_FOLDER);
    must('sudo', '-n', 'chown', '-R', `${APP_USER}:`, APP_FOLDER);
  }

  run(command) {
    const settings = { PATH: process.env.PATH, LANG: 'C.UTF-8', CI: 'true', ...app.env };
    const shell = ['bash', '-c', command];
    const [program, ...parameters] = app.needs_docker
      ? shell
      : ['sudo', '-n', '-u', APP_USER, '-H', 'env', '-i', `HOME=/home/${APP_USER}`,
        ...Object.entries(settings).map(([name, value]) => `${name}=${value}`), ...shell];
    const child = spawn(program, parameters, {
      cwd: APP_FOLDER,
      env: app.needs_docker ? { ...settings, HOME: process.env.HOME } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const keep = (part) => { this.log = (this.log + part).slice(-MAX_LOG * 4); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.ended = new Promise((resolve) => {
      child.on('error', () => resolve(1));
      child.on('exit', (code) => resolve(code ?? 1));
    });
    return child;
  }

  async finish(command) {
    const child = this.run(command);
    // The timer must not keep the program alive after the command has ended.
    const late = new Promise((resolve) => {
      setTimeout(resolve, Math.max(0, deadline - Date.now()), 'late').unref();
    });
    return (await Promise.race([child.ended, late])) === 0;
  }

  /// Returns why the app did not start, or nothing.
  async start() {
    if (await isAnswering()) return 'busy';
    this.place();
    if (app.install && !(await this.finish(app.install))) return 'install';
    this.main = this.run(app.start);
    let code = null;
    this.main.ended.then((ended) => { code = ended; });
    const until = Math.min(deadline, Date.now() + app.ready_seconds * 1000);
    while (Date.now() < until) {
      // A command such as "docker compose up -d" ends well and leaves the app running.
      if (code) return 'start';
      if (await isReady()) return null;
      await sleep(500);
    }
    return 'start';
  }

  async stop() {
    if (app.stop) await this.finish(app.stop);
    if (app.needs_docker) {
      try { process.kill(-this.main.pid, 'SIGKILL'); } catch { /* It has ended already. */ }
    } else {
      // Also reaches what the app has started and left behind.
      spawnSync('sudo', ['-n', 'pkill', '-KILL', '-u', APP_USER]);
    }
    for (let tries = 0; tries < 50 && (await isAnswering()); tries += 1) await sleep(200);
    must('sudo', '-n', 'rm', '-rf', APP_FOLDER);
  }
}

function isAnswering() {
  const { hostname, port, protocol } = new URL(app.address);
  return new Promise((resolve) => {
    const socket = connect(Number(port) || (protocol === 'https:' ? 443 : 80), hostname);
    const end = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(1000, () => end(false));
    socket.on('connect', () => end(true));
    socket.on('error', () => end(false));
  });
}

async function isReady() {
  try {
    const answer = await fetch(new URL(app.ready, origin), {
      redirect: 'manual', signal: AbortSignal.timeout(5000),
    });
    return answer.status < 400;
  } catch {
    return false;
  }
}

// Steps and checks ------------------------------------------------------------------------------

/// A step that could not be done. Nothing after it was tried.
class Stopped extends Error {}

/// For the calls that Playwright would wait for without an end.
async function answered(call) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('It does not answer')), ANSWER_MS);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function shown(locator) {
  const all = await answered(locator.all());
  const seen = await answered(
    Promise.all(all.slice(0, 30).map((one) => one.isVisible().catch(() => false))),
  );
  return all.filter((_, index) => seen[index]);
}

/// Waits for exactly one visible element. Guessing among several could press the wrong button.
async function only(find) {
  const until = Date.now() + PATIENCE_MS;
  for (;;) {
    let why = 'not_found';
    for (const exact of [true, false]) {
      const found = await shown(find(exact));
      if (found.length === 1) return found[0];
      if (found.length > 1) { why = 'ambiguous'; break; }
    }
    if (Date.now() > until) throw new Stopped(why);
    await sleep(100);
  }
}

const field = (page, label) => (exact) =>
  page.getByLabel(label, { exact }).or(page.getByPlaceholder(label, { exact }));

async function doStep(page, step, files) {
  const options = { timeout: PATIENCE_MS };
  switch (step.do) {
    case 'open': {
      const target = new URL(step.path, origin);
      if (target.origin !== origin) throw new Stopped('failed');
      const before = files.length;
      try {
        await page.goto(target.href, { timeout: 30_000, waitUntil: 'load' });
      } catch (error) {
        // An address that only gives a file leaves the page as it is.
        if (!(await waitFor(() => files.length > before, 1000))) throw error;
      }
      return;
    }
    case 'click':
      return (await only((exact) => page.getByRole(step.role, { name: step.name, exact }))).click(options);
    case 'fill':
      return (await only(field(page, step.label))).fill(step.text, options);
    case 'choose':
      return void (await (await only(field(page, step.label))).selectOption({ label: step.option }, options));
    case 'tick':
      return (await only(field(page, step.label))).setChecked(step.on, options);
    case 'press':
      return answered(page.keyboard.press(step.key));
    default:
      throw new Stopped('failed');
  }
}

/// Asks until the answer is yes or the patience is over, and returns the last answer.
async function waitFor(ask, patience = PATIENCE_MS) {
  const until = Date.now() + patience;
  for (;;) {
    const answer = await ask();
    if (answer || Date.now() > until) return answer;
    await sleep(100);
  }
}

const firstShown = (find) => waitFor(async () => (await shown(find))[0] ?? null);

/// Says whether a check holds, and which element shows it.
async function doCheck(page, check, files) {
  switch (check.is) {
    case 'text': {
      const element = await firstShown(page.getByText(check.text));
      return { held: element !== null, element };
    }
    case 'element': {
      const element = await firstShown(page.getByRole(check.role, { name: check.name }));
      return { held: element !== null, element };
    }
    case 'no_text':
      return { held: await isGone(page.getByText(check.text)) };
    case 'no_element':
      return { held: await isGone(page.getByRole(check.role, { name: check.name })) };
    case 'field': {
      const element = await firstShown(field(page, check.label)(false));
      const holds = async () => (await element.inputValue().catch(() => null)) === check.value;
      return { held: element !== null && (await waitFor(holds)), element };
    }
    case 'address':
      return { held: await waitFor(() => address(page) === check.path) };
    case 'file':
      return { held: await waitFor(() => files.some((file) => fits(file, check))) };
    default:
      return { held: false };
  }
}

// Downloads -------------------------------------------------------------------------------------

/// Without a difference in case or spaces, as the server compares.
const folded = (text) => text.split(/\s+/).filter(Boolean).join(' ').toLowerCase();

const fits = (file, check) => file.text !== null
  && folded(file.name).includes(folded(check.name)) && folded(file.text).includes(folded(check.text));

/// Reads what the app gives to the browser. A file that is no text is only named.
async function keepFile(download, files) {
  if (files.length >= MAX_FILES) return;
  const file = { name: download.suggestedFilename().slice(0, 200), text: null };
  files.push(file);
  try {
    const path = await download.path();
    if (statSync(path).size > MAX_FILE_BYTES) return;
    file.text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
    if (file.text.includes('\0')) file.text = null;
  } catch { /* It did not arrive, or it is no text. */ }
}

/// The lines that a check is about, or the first ones. The whole file could be long.
function excerpt(file, checks) {
  if (file.text === null || file.text.length <= MAX_FILE_TEXT) return file;
  const wanted = checks.filter((check) => check.is === 'file' && fits(file, check));
  const lines = file.text.split('\n');
  const held = lines.filter((line) => wanted.some((check) => folded(line).includes(folded(check.text))));
  return { ...file, text: [...held.slice(0, 5), ...lines].join('\n').slice(0, MAX_FILE_TEXT) };
}

const isGone = (locator) => waitFor(async () => (await shown(locator)).length === 0);

/// Empty when the page belongs to someone else.
function address(page) {
  const url = new URL(page.url());
  return url.origin === origin ? url.pathname + url.search : '';
}

// One attempt -----------------------------------------------------------------------------------

async function attempt(browser, session, item, side) {
  const seen = {
    stopped: null, steps_ms: [], checks: [], checked_ms: null, address: '', text: '', outline: '',
    page_errors: [], server_errors: [], target: null, files: [],
  };
  const files = [];
  const context = await browser.newContext({
    ...session.context, recordVideo: { dir: videos, size: SIZE },
  });
  // Also for a file that opens in a tab of its own.
  context.on('page', (opened) => opened.on('download', (download) => void keepFile(download, files)));
  const page = await context.newPage();
  await fillTab(page, session.tab);
  const start = Date.now();
  const note = (list, text) => { if (list.length < 5) list.push(String(text).slice(0, 300)); };
  page.on('pageerror', (error) => note(seen.page_errors, error.message));
  page.on('response', (answer) => {
    const url = new URL(answer.url());
    if (url.origin === origin && answer.status() >= 500) {
      note(seen.server_errors, `${answer.status()} ${url.pathname}`);
    }
  });
  const picture = (name) => page.screenshot({
    path: join(out, `${item.id}-${side}-${name}.png`), animations: 'disabled', scale: 'css', timeout: 15_000,
  });
  try {
    for (const [index, step] of item.steps.entries()) {
      try {
        await doStep(page, step, files);
      } catch (error) {
        const why = error instanceof Stopped ? error.message : 'failed';
        seen.stopped = { step: index, why };
        break;
      }
      seen.steps_ms.push(Date.now() - start);
      if (index === 0) await picture('start');
      // So that someone who watches the recording can follow.
      await sleep(STEP_PAUSE_MS);
    }
    if (!seen.stopped) {
      let target = null;
      for (const check of item.checks) {
        const { held, element } = await doCheck(page, check, files);
        seen.checks.push(held);
        if (held) target ??= element;
      }
      if (target) {
        await target.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        seen.target = await answered(target.evaluate(middle)).catch(() => null);
      }
    }
    seen.checked_ms = Date.now() - start;
    seen.files = files.map((file) => excerpt(file, item.checks));
    seen.address = address(page);
    seen.text = (await answered(page.evaluate(() => document.body?.innerText ?? ''))).slice(0, MAX_TEXT);
    seen.outline = (await page.locator('body').ariaSnapshot({ timeout: 5000 })).slice(0, MAX_TEXT);
    await picture('end');
    // Lets the recording rest on the result.
    await sleep(1500);
  } catch (error) {
    note(seen.page_errors, `The page could not be read: ${error.message}`);
  }
  seen.length_ms = Date.now() - start;
  const video = await page.video()?.path();
  await context.close();
  if (video) keepVideo(video, `${item.id}-${side}.webm`);
  return seen;
}

/// The middle of what an element shows. The element itself can be as wide as the page.
function middle(element) {
  const inside = document.createRange();
  inside.selectNodeContents(element);
  let box = inside.getBoundingClientRect();
  if (!box.width || !box.height) box = element.getBoundingClientRect();
  return [box.x + box.width / 2, box.y + box.height / 2].map(Math.round);
}

/// The last attempt is the one that is shown.
function keepVideo(from, name) {
  const { size } = statSync(from);
  const to = join(out, name);
  videoBytes -= statSync(to, { throwIfNoEntry: false })?.size ?? 0;
  rmSync(to, { force: true });
  if (size > MAX_VIDEO_BYTES || videoBytes + size > MAX_VIDEOS_BYTES) {
    rmSync(from);
    return;
  }
  videoBytes += size;
  renameSync(from, to);
}

/// An attempt that broke off before its last check does not hold.
const holds = (item, seen) =>
  !seen.stopped && seen.checks.length === item.checks.length && seen.checks.every(Boolean);

/// A result that would speak against a version is looked at again before anyone hears of it.
function tries(item, side, first) {
  if (holds(item, first)) return 1;
  if (side === 'old') return 2;
  const [before] = report.items[item.id].old;
  return item.kind === 'flow' && !(before && holds(item, before)) ? 1 : 3;
}

// Both versions ---------------------------------------------------------------------------------

/// Signs in once. Every attempt begins with the same cookies and storage.
async function signIn(browser, settings) {
  const context = await browser.newContext(settings);
  try {
    const page = await context.newPage();
    for (const step of app.sign_in) await doStep(page, step, []);
    await page.waitForLoadState('load');
    await sleep(500);
    // What an app keeps in the tab only is not part of the storage state.
    const tab = new URL(page.url()).origin === origin
      ? await answered(page.evaluate(() => Object.entries(sessionStorage)))
      : [];
    return { context: { ...settings, storageState: await answered(context.storageState()) }, tab };
  } finally {
    await context.close();
  }
}

/// Puts back what the app kept in the tab, on an empty page, so that none of its code runs yet.
async function fillTab(page, tab) {
  if (tab.length === 0) return;
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
  await page.goto(origin, { timeout: 30_000 });
  await answered(page.evaluate((entries) => {
    for (const [key, value] of entries) sessionStorage.setItem(key, value);
  }, tab));
  // From the app's own address, a page that differs only after the # would not load.
  await page.goto('about:blank');
  await page.unroute('**/*');
}

async function trySide(browser, side, source) {
  const began = Date.now();
  const result = { problem: null, late: false, seconds: 0, log: '' };
  report[side] = result;
  const settings = {
    viewport: SIZE, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC',
    colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block',
  };
  // A download that failed or a slow start is not the fault of the code.
  for (let round = 1; round <= 2; round += 1) {
    const running = new App(source);
    try {
      result.problem = await running.start();
      let session = { context: settings, tab: [] };
      if (!result.problem && app.sign_in.length > 0) {
        try {
          session = await signIn(browser, settings);
        } catch {
          result.problem = 'sign_in';
        }
      }
      // The version was not ready in time, which says nothing about its code.
      result.late = Boolean(result.problem) && isLate();
      result.seconds = Math.round((Date.now() - began) / 1000);
      if (!result.problem) {
        console.log(`${side}: started after ${result.seconds} s`);
        await tryItems(browser, session, side);
      }
    } finally {
      await running.stop();
      result.log = running.log.slice(-MAX_LOG);
    }
    if (!result.problem || isLate()) break;
    console.log(`${side}: ${result.problem}, round ${round}`);
  }
}

async function tryItems(browser, session, side) {
  // The old version may use only its share, or nothing could be compared.
  const share = side === 'old' ? Date.now() + (deadline - Date.now()) / 2 : deadline;
  for (const item of items) {
    const seen = report.items[item.id][side];
    let wanted = 1;
    while (seen.length < wanted) {
      if (Date.now() > share) {
        report.out_of_time = true;
        return;
      }
      seen.push(await attempt(browser, session, item, side));
      if (seen.length === 1) wanted = tries(item, side, seen[0]);
    }
    console.log(`${side}: ${item.id} tried ${seen.length} times`);
  }
}

mkdirSync(out, { recursive: true });
mkdirSync(videos, { recursive: true });
if (!app.needs_docker) separate();
const browser = await chromium.launch();
try {
  await trySide(browser, 'old', process.env.PROOF_OLD);
  // Without the old version there is nothing to compare with.
  if (!report.old.problem) await trySide(browser, 'new', process.env.PROOF_NEW);
} finally {
  // Written first, so that a failed clean-up does not lose it.
  writeFileSync(join(out, 'result.json'), JSON.stringify(report));
  await browser.close();
  rmSync(videos, { recursive: true, force: true });
}
