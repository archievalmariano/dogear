// The Worker's entry: the cron handler only. No fetch handler, so nothing on the internet
// can reach it. It must export nothing else (workerd refuses a plain value exported here).
import { dispatch } from "./dispatch.js";

const log = (fields) => console.log(JSON.stringify(fields));

export default {
  // A failure rejects the invocation, so Cloudflare records it as an error; the next slot,
  // GitHub's own crons and the watchdog follow.
  async scheduled(event, env) {
    try {
      log({ level: "info", cron: event.cron, ...await dispatch(env, event.cron, event.scheduledTime) });
    } catch (err) {
      log({ level: "error", cron: event.cron, msg: err.message });
      throw err;
    }
  },
};
