import { flagsFor } from "./flags.js";

export async function homePage(userId: string) {
  const flags = await flagsFor(userId);

  const banner = flags.isFeatureEnabled("holiday_banner") ? String(flags.getFeatureValue("holiday_banner") ?? "Happy holidays!") : null;

  // Old search was replaced long ago; this flag has been ON for everyone for months.
  let search: string;
  if (flags.isFeatureEnabled("search_v2")) {
    search = "search-v2 (vector)";
  } else {
    search = "search-v1 (keyword)";
  }

  const headline = String(flags.getFeatureValue("headline_experiment") ?? "Shop the sale");

  return { banner, search, headline };
}
