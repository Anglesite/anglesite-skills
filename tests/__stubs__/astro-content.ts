// Stub for Astro's virtual `astro:content` module: the collection as written,
// with the real Zod, so tests can validate frontmatter against the schemas.
export { z } from "zod";
export const defineCollection = <T>(collection: T): T => collection;
