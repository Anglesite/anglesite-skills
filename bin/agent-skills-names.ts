// Names of the skills in the Open Agent Skills export. In the plugin, Claude
// shows `/anglesite:check`, so short names are clear there. Other agents put
// the skills of all publishers in one flat list, and some (Codex) show the model
// only the names. So each exported name starts with "anglesite-", and a source
// name that doesn't say what the skill does gets a fuller one here.
//
// A published name is what people install and type: changing one leaves the old
// copy on their computers until they remove it.

const PREFIX = "anglesite-";

/** Source name -> the part after the prefix. Skills not listed keep their name. */
export const FULLER_NAMES: Record<string, string> = {
  check: "check-website",
  consent: "cookie-consent",
  contact: "contact-form",
  convert: "convert-project",
  domain: "domain-dns",
  email: "business-email",
  experiment: "ab-test",
  export: "export-website",
  giscus: "giscus-comments",
  import: "import-website",
  inbox: "form-inbox",
  menu: "restaurant-menu",
  photography: "photo-shot-list",
  print: "print-materials",
  qr: "qr-codes",
  repurpose: "repurpose-post",
  reputation: "review-replies",
  search: "site-search",
  seasonal: "seasonal-content",
  share: "share-button",
  start: "create-website",
  stats: "traffic-stats",
  tracking: "ad-tracking",
  update: "update-website",
};

/** The name a source skill has in the export. */
export function exportName(source: string): string {
  return PREFIX + (FULLER_NAMES[source] ?? source);
}
