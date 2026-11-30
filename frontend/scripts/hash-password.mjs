import { hashPassword } from "../src/server/password.ts";

let password = "";
process.stdin.setEncoding("utf8");
for await (const piece of process.stdin) {
  password += piece;
  if (password.length > 129) break;
}
try {
  process.stdout.write(await hashPassword(password.replace(/\r?\n$/, "")) + "\n");
} catch {
  console.error("Передайте пароль длиной от 12 до 128 символов через stdin.");
  process.exitCode = 1;
}
