import { existsSync, readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import type { ConfigSchema } from "./config.d";

/*
    The server reads server/config.json, creating it from config.example.json on
    first run. Three environment variables can change that, so one checkout or one
    container image can serve several purposes without editing the file:

      SERVER_CONFIG    path of a different config file to load instead
      SERVER_HOSTNAME  overrides "hostname"
      SERVER_PORT      overrides "port"
      SERVER_MAP       overrides "map", for example "normal" or "singleBuilding:barn"

    Public addresses, allowed origins and the other network settings have their
    own variables; see utils/net.ts.
*/
const customPath = process.env.SERVER_CONFIG?.trim();

if (!customPath && !existsSync("config.json") && existsSync("config.example.json")) {
    writeFileSync("config.json", readFileSync("config.example.json", "utf8"));
}

const file = (
    await import(customPath ? resolve(customPath) : "../../config.json") as { default: unknown }
).default as ConfigSchema;

const envPort = Number(process.env.SERVER_PORT);
const envHostname = process.env.SERVER_HOSTNAME?.trim();
const envMap = process.env.SERVER_MAP?.trim();

export const Config: ConfigSchema = {
    ...file,
    ...(envHostname ? { hostname: envHostname } : {}),
    ...(Number.isInteger(envPort) && envPort > 0 ? { port: envPort } : {}),
    ...(envMap ? { map: envMap } : {})
};
