import { Plugin } from "@opencode/plugin/tui";
import { consumeUnseenWarnings } from "./core-runner.mjs";

export default Plugin.define({
  id: "family-quota-tracker.tui",
  setup(context) {
    const timers = new Set();

    const checkWarnings = () => {
      try {
        const unseen = consumeUnseenWarnings("opencode-tui");
        for (const w of unseen) {
          context.ui.toast.show({
            title: "Family Quota",
            message: w.message,
            variant: "warning",
            duration: 12000,
          });
          context.attention
            ?.notify?.({
              title: "Family Quota",
              message: w.message,
              notification: { when: "blurred" },
            })
            ?.catch?.(() => {});
        }
      } catch {}
    };

    const scheduleAfterFlush = () => {
      checkWarnings();
      const t = setTimeout(() => {
        timers.delete(t);
        checkWarnings();
      }, 6500);
      timers.add(t);
    };

    const stop = context.data.on("session.step.ended", scheduleAfterFlush);

    return () => {
      stop();
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  },
});
