import { pathToFileURL } from "node:url";

const installerPath = process.argv[2];
if (installerPath === undefined) {
  process.stderr.write("missing t3-pstack installer path\n");
  process.exit(2);
}

process.argv = [process.argv[0], installerPath, ...process.argv.slice(3)];
let exitScheduled = false;

function scheduleExitAfterSummary(text) {
  if (exitScheduled) {
    return;
  }
  if (/(?:^|\r?\n)T3 (?:on|off) \| [^\r\n]*\r?\n?$/.test(text)) {
    exitScheduled = true;
    setTimeout(() => {
      const code = typeof process.exitCode === "number" ? process.exitCode : 0;
      process.exit(code);
    }, 50);
  }
}

const originalLog = console.log.bind(console);
const originalError = console.error.bind(console);
console.log = (...args) => {
  originalLog(...args);
  scheduleExitAfterSummary(args.map((value) => String(value)).join(" "));
};
console.error = (...args) => {
  originalError(...args);
  scheduleExitAfterSummary(args.map((value) => String(value)).join(" "));
};

await import(pathToFileURL(installerPath).href);
