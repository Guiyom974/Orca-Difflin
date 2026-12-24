/**
 * A tiny interactive "agent" used by tests in place of a real CLI. It prints a prompt and answers lines:
 *   "work <x>"  prints progress for ~600 ms, then the prompt again
 *   "ask"       prints a yes/no question (the session should look blocked)
 *   "env"       prints OD_* variables so tests can check injection
 *   "args"      prints the arguments it was started with
 *   "flood <n>" prints n KiB of coloured lines in many small writes, then a yes/no question
 *   "exit"      exits with code 0
 */
import { createInterface } from "node:readline";

const prompt = () => process.stdout.write("fake> ");
process.stdout.write("fake agent ready\n");
prompt();
const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  const line = raw.trim();
  if (line.startsWith("work")) {
    let n = 0;
    const t = setInterval(() => {
      process.stdout.write(`working ${line.slice(5)} ${++n}\n`);
      if (n === 3) {
        clearInterval(t);
        prompt();
      }
    }, 200);
  } else if (line === "ask") {
    process.stdout.write("Do you want to proceed? (y/n) ");
  } else if (line === "env") {
    process.stdout.write(`agent=${process.env.OD_AGENT_ID} session=${process.env.OD_SESSION_ID} token=${process.env.OD_TOKEN ? "set" : "missing"}\n`);
    prompt();
  } else if (line === "args") {
    process.stdout.write(`args=${process.argv.slice(2).join(" ")}\n`);
    prompt();
  } else if (line.startsWith("flood ")) {
    // Small writes on purpose: TUIs redraw in many little chunks, the worst case for per-chunk work.
    const kib = Math.min(Number(line.slice(6)) || 1, 64 * 1024);
    const row = "\u001b[32mok\u001b[0m line of build output padded to about sixty-four chars\n";
    let left = kib * 1024;
    let n = 0;
    while (left > 0) {
      process.stdout.write(`${++n} ${row}`);
      left -= row.length + 8;
    }
    process.stdout.write("Do you want to proceed? (y/n) ");
  } else if (line === "exit") {
    process.exit(0);
  } else {
    process.stdout.write(`echo ${line}\n`);
    prompt();
  }
});
