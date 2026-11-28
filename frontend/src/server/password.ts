import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const format = /^scrypt:([a-f\d]{32}):([a-f\d]{128})$/;
const placeholder = `scrypt:${"0".repeat(32)}:${"0".repeat(128)}`;
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

export function validPasswordHash(value: unknown): value is string {
  return typeof value === "string" && format.test(value);
}

function compute(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, options, (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function verifyPassword(password: string, stored?: string): Promise<boolean> {
  const parts = format.exec(stored ?? placeholder);
  if (!parts) return false;
  const actual = await compute(password, Buffer.from(parts[1], "hex"));
  const matches = timingSafeEqual(actual, Buffer.from(parts[2], "hex"));
  return stored !== undefined && matches;
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12 || password.length > 128) {
    throw new Error("Длина пароля должна быть от 12 до 128 символов.");
  }
  const salt = randomBytes(16);
  const digest = await compute(password, salt);
  return `scrypt:${salt.toString("hex")}:${digest.toString("hex")}`;
}
