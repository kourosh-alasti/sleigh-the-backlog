import { serverless } from "@sleigh/workstreams/database";

export const prefix = serverless ? "/tms" : "";
export const tmsPath = (path: string) => (prefix && path === "/" ? prefix : prefix + path);
