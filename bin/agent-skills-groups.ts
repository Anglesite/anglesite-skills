// Sections for the skills.sh repo page of Anglesite/agent-skills. The build
// writes these into the published skills.sh.json (schema:
// https://skills.sh/schemas/skills.sh.schema.json) and warns — failing a
// --strict build — when a skill is missing, listed twice, or unknown, so a new
// skill has to be placed in a group before it ships. The groups use source names;
// the published file has the exported ones.

import { exportName } from "./agent-skills-names.ts";

export interface SkillGroup {
  title: string;
  description: string;
  skills: string[];
}

export const SKILL_GROUPS: SkillGroup[] = [
  {
    title: "Get started & run the site",
    description: "Create a site, keep it healthy and backed up, publish it, and set up its domain and email.",
    skills: ["start", "check", "update", "backup", "deploy", "domain", "email", "export"],
  },
  {
    title: "Move an existing site",
    description: "Bring content and design over from another platform, project, or design tool.",
    skills: ["import", "convert", "design-import", "redirects"],
  },
  {
    title: "Design & brand",
    description: "Visual identity, themes, motion, images, and printed materials.",
    skills: [
      "design-interview",
      "themes",
      "freedesignmd",
      "animate",
      "creative-canvas",
      "og-images",
      "optimize-images",
      "photography",
      "print",
      "qr",
    ],
  },
  {
    title: "Pages & content",
    description: "Add pages and the content a small business needs, in one language or many.",
    skills: ["new-page", "business-info", "menu", "podcast", "copy-edit", "i18n", "search", "seasonal", "pwa"],
  },
  {
    title: "Sell & take payments",
    description: "Stores, buy buttons, donations, memberships, and bookings.",
    skills: [
      "add-store",
      "buy-button",
      "shopify-buy-button",
      "snipcart",
      "lemon-squeezy",
      "paddle",
      "donations",
      "membership",
      "booking",
    ],
  },
  {
    title: "Reach & engage visitors",
    description: "Forms, newsletters, comments, sharing, reviews, and the open social web.",
    skills: [
      "contact",
      "forms",
      "inbox",
      "newsletter",
      "giscus",
      "share",
      "social-media",
      "repurpose",
      "reputation",
      "testimonials",
      "indieweb",
    ],
  },
  {
    title: "Measure & optimize",
    description: "Search visibility, analytics, experiments, ad pixels, and consent.",
    skills: ["seo", "stats", "experiment", "tracking", "consent"],
  },
];

/** Problems with SKILL_GROUPS against the skills actually built. */
export function checkGroups(groups: SkillGroup[], built: string[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const builtSet = new Set(built);
  for (const g of groups) {
    for (const s of g.skills) {
      if (seen.has(s)) problems.push(`GROUPS: ${s} is in both "${seen.get(s)}" and "${g.title}"`);
      seen.set(s, g.title);
      if (!builtSet.has(s)) problems.push(`GROUPS: "${g.title}" lists unknown skill ${s}`);
    }
  }
  for (const s of built) {
    if (!seen.has(s)) problems.push(`GROUPS: ${s} is in no group — add it to bin/agent-skills-groups.ts`);
  }
  return problems;
}

/** The published skills.sh.json. */
export function renderSkillsShConfig(groups: SkillGroup[]): string {
  return (
    JSON.stringify(
      {
        $schema: "https://skills.sh/schemas/skills.sh.schema.json",
        notGrouped: "bottom",
        groupings: groups.map(({ title, description, skills }) => ({
          title,
          description,
          skills: skills.map(exportName),
        })),
      },
      null,
      2,
    ) + "\n"
  );
}
