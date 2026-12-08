#!/usr/bin/env node
// Import videos from a folder-per-account source (e.g. a synced Google Drive
// folder) into AutoSocial queues, and optionally set each account's daily
// posting times.
//
//   node scripts/import-folders.js --source "G:/My Drive/Accounts"
//   node scripts/import-folders.js --source ... --platforms instagram,youtube
//   node scripts/import-folders.js --source ... --times 09:00,14:00,19:00 --stagger 12
//   node scripts/import-folders.js --source ... --frames-dir review-frames --dry-run
//
// Each subfolder of --source becomes one account (created if missing). Every
// new video is copied into queue/<account>/<platform>/pending for each
// platform. A caption file next to the source video (<name>.txt) is copied
// along with it. Already-imported videos are remembered in
// queue/<account>/.import-manifest.json and skipped on later runs, even after
// they have been posted and moved out of pending.

const fs = require("fs/promises");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const accountManager = require("../src/account-manager");
const { config } = require("../src/config");

const execFileAsync = promisify(execFile);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".avi", ".mkv"]);
const PLATFORM_STATE_FILES = {
  tiktok: "tiktok-scheduler-state.json",
  instagram: "instagram-scheduler-state.json",
  youtube: "youtube-scheduler-state.json",
};

function parseArgs(argv) {
  const args = { platforms: ["instagram", "youtube"], stagger: 12, platformOffset: 25, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${key}`);
      i += 1;
      return value;
    };
    if (key === "--source") args.source = next();
    else if (key === "--platforms") args.platforms = next().split(",").map((p) => p.trim()).filter(Boolean);
    else if (key === "--times") args.times = next().split(",").map((t) => t.trim()).filter(Boolean);
    else if (key === "--stagger") args.stagger = Number(next());
    else if (key === "--platform-offset") args.platformOffset = Number(next());
    else if (key === "--frames-dir") args.framesDir = next();
    else if (key === "--dry-run") args.dryRun = true;
    else if (key === "--help" || key === "-h") args.help = true;
    else throw new Error(`Unknown option: ${key}`);
  }
  for (const platform of args.platforms) {
    if (!PLATFORM_STATE_FILES[platform]) throw new Error(`Unknown platform: ${platform}`);
  }
  return args;
}

function addMinutes(hhmm, minutes) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) throw new Error(`Invalid time "${hhmm}". Use HH:MM (24h).`);
  const total = (Number(match[1]) * 60 + Number(match[2]) + minutes) % (24 * 60);
  const h = String(Math.floor(total / 60)).padStart(2, "0");
  const m = String(total % 60).padStart(2, "0");
  return `${h}:${m}`;
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJson(p, fallback) {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return fallback;
  }
}

async function findOrCreateAccount(folderName, dryRun) {
  const accounts = await accountManager.getAllAccounts();
  const wanted = folderName.trim().toLowerCase();
  const found = accounts.find((a) => a.name.toLowerCase() === wanted || a.id === wanted);
  if (found) return { account: found, created: false };
  if (dryRun) return { account: { id: `(new) ${folderName}`, name: folderName }, created: true };
  const result = await accountManager.addAccount(folderName);
  const account = result?.account || result;
  return { account, created: true };
}

async function extractFrames(videoPath, outDir) {
  await fs.mkdir(outDir, { recursive: true });
  let duration = 0;
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", videoPath,
    ]);
    duration = Number.parseFloat(stdout) || 0;
  } catch {
    // fall through with duration 0
  }
  const points = duration > 0 ? [0.15, 0.5, 0.85].map((f) => f * duration) : [0];
  const stem = path.parse(videoPath).name;
  for (let i = 0; i < points.length; i += 1) {
    await execFileAsync("ffmpeg", [
      "-y", "-loglevel", "error", "-ss", points[i].toFixed(2), "-i", videoPath,
      "-frames:v", "1", "-vf", "scale=480:-2", path.join(outDir, `${stem}_${i + 1}.jpg`),
    ]);
  }
}

async function importAccount(folderPath, folderName, args) {
  const { account, created } = await findOrCreateAccount(folderName, args.dryRun);
  const accountQueueBase = path.resolve(config.projectRoot, "queue", account.id);
  const manifestPath = path.join(accountQueueBase, ".import-manifest.json");
  const manifest = await readJson(manifestPath, { imported: {} });

  if (!args.dryRun) await accountManager.ensureAccountDirs(account.id);
  const queueDirs = accountManager.getAccountQueueDirs(account.id);

  const entries = await fs.readdir(folderPath, { withFileTypes: true });
  const videos = entries
    .filter((e) => e.isFile() && VIDEO_EXTENSIONS.has(path.extname(e.name).toLowerCase()))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  let added = 0;
  let skipped = 0;
  for (const name of videos) {
    const src = path.join(folderPath, name);
    const stat = await fs.stat(src);
    const key = `${name}|${stat.size}`;
    if (manifest.imported[key]) {
      skipped += 1;
      continue;
    }
    const captionSrc = path.join(folderPath, `${path.parse(name).name}.txt`);
    const hasCaption = await exists(captionSrc);

    for (const platform of args.platforms) {
      const pending = queueDirs[platform]?.pending;
      if (!pending) throw new Error(`No ${platform} queue for account ${account.id}`);
      if (args.dryRun) continue;
      await fs.copyFile(src, path.join(pending, name));
      if (hasCaption) await fs.copyFile(captionSrc, path.join(pending, `${path.parse(name).name}.txt`));
    }
    if (args.framesDir && !args.dryRun) {
      await extractFrames(src, path.resolve(args.framesDir, account.id));
    }
    manifest.imported[key] = { importedAt: new Date().toISOString(), platforms: args.platforms, hadCaption: hasCaption };
    added += 1;
    console.log(`  + ${name}${hasCaption ? "" : "  (no caption yet)"}`);
  }

  if (!args.dryRun && added) {
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  }
  return { account, created, added, skipped, total: videos.length };
}

async function writeSchedule(accountId, platform, times, dryRun) {
  const stateDir = path.resolve(config.projectRoot, ".scheduler-state", accountId);
  const statePath = path.join(stateDir, PLATFORM_STATE_FILES[platform]);
  const state = await readJson(statePath, {});
  state.schedulePlan = { type: "daily-times", times: [...times].sort() };
  if (dryRun) return;
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.source) {
    const usage = require("fs").readFileSync(__filename, "utf8").split("\n").slice(1, 17);
    console.log(usage.join("\n").replace(/^\/\/ ?/gm, ""));
    process.exit(args.help ? 0 : 1);
  }

  const sourceRoot = path.resolve(args.source);
  const folders = (await fs.readdir(sourceRoot, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  if (!folders.length) throw new Error(`No account folders found in ${sourceRoot}`);

  console.log(`${args.dryRun ? "[dry run] " : ""}Importing ${folders.length} account folder(s) from ${sourceRoot}`);
  console.log(`Platforms: ${args.platforms.join(", ")}\n`);

  for (let index = 0; index < folders.length; index += 1) {
    const folderName = folders[index];
    console.log(`${folderName}`);
    const result = await importAccount(path.join(sourceRoot, folderName), folderName, args);
    console.log(
      `  account "${result.account.id}"${result.created ? " (created)" : ""}: ` +
      `${result.added} new, ${result.skipped} already imported, ${result.total} in folder`
    );

    if (args.times) {
      for (let p = 0; p < args.platforms.length; p += 1) {
        const offset = index * args.stagger + p * args.platformOffset;
        const times = args.times.map((t) => addMinutes(t, offset));
        await writeSchedule(result.account.id, args.platforms[p], times, args.dryRun);
        console.log(`  ${args.platforms[p]} schedule: ${times.join(", ")}`);
      }
    }
    console.log("");
  }

  if (args.times) {
    console.log("Schedules saved. Start each account's schedulers from the dashboard to activate them.");
  }
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
