import { fileURLToPath } from "node:url";

/** @type {import('next').NextConfig} */
const config = {
  poweredByHeader: false,
  devIndicators: false,
  turbopack: { root: fileURLToPath(new URL("..", import.meta.url)) },
  serverExternalPackages: ["nodemailer", "pdfmake"],
};

export default config;
