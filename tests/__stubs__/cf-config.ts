// Stands in for `cf/config`, which only the template installs. Like the real
// module, each helper returns a plain description of the binding.

type Options = Record<string, unknown>;
const describe = (type: string) => (options: Options = {}) => ({ type, ...options });

export const defineConfig = <T>(config: T): T => config;
export const bindings = {
  assets: describe("assets"),
  text: (value: string) => ({ type: "text", value }),
  json: (value: unknown) => ({ type: "json", value }),
  kv: describe("kv"),
  d1: describe("d1"),
  r2: describe("r2"),
  queue: describe("queue"),
  sendEmail: describe("send-email"),
  analyticsEngineDataset: describe("analytics-engine-dataset"),
};
export const exports = { durableObject: describe("durable-object") };
export const triggers = { scheduled: describe("scheduled"), queue: describe("queue") };
