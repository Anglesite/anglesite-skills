// A/B experiment conversion beacon.
// See `docs/workflows/experiment.md` and the `/anglesite:experiment` skill.
//
// Mark the element whose use counts as success with
// `data-experiment-goal="<metric>"` — a form (counted when submitted) or a
// link/button (counted when clicked) — and load this script on the page:
//
//   <script>import "../scripts/experiment-goal.ts";</script>
//
// The beacon only names the goal. The Worker (worker/site-entry.js) reads the
// visitor's own assignment cookie to decide which experiment and version get
// the credit, so no identifier leaves the page and nothing is sent to a third
// party. Each goal is reported once per browser tab session.

const ENDPOINT = "/ab/event";

function report(goal: string | undefined): void {
  if (!goal) return;
  const key = `experiment-goal:${goal}`;
  try {
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, "1");
  } catch {
    // Storage blocked — report anyway; the analysis caps conversions at visitors.
  }
  navigator.sendBeacon(ENDPOINT, JSON.stringify({ goal }));
}

document.addEventListener(
  "submit",
  (event) => {
    const form = (event.target as Element | null)?.closest<HTMLElement>(
      "form[data-experiment-goal]",
    );
    report(form?.dataset.experimentGoal);
  },
  true,
);

document.addEventListener(
  "click",
  (event) => {
    const target = (event.target as Element | null)?.closest<HTMLElement>(
      "a[data-experiment-goal], button[data-experiment-goal]",
    );
    report(target?.dataset.experimentGoal);
  },
  true,
);
