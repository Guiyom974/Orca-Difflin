/**
 * A tiny interactive "agent" used by tests in place of a real CLI. It prints a prompt and answers lines:
 *   "work <x>"  prints progress for ~600 ms, then the prompt again
 *   "ask"       prints a yes/no question (the session should look blocked)
 *   "env"       prints OD_* variables so tests can check injection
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
  } else if (line === "exit") {
    process.exit(0);
  } else {
    process.stdout.write(`echo ${line}\n`);
    prompt();
  }
});
