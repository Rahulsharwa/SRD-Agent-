import type { SearchCriteria } from "@/lib/v2/discovery";

export type DiscoverySample = {
  person: string; jobTitle: string; company: string; industry: string;
  country: string; location: string; size: string; website: string;
  linkedin: string; email: string; verification: "Verified" | "Pending" | "Unverified";
  enriched: boolean; source: SearchCriteria["source"];
};

type Example = [
  string, string, string, string, string, string, string,
  DiscoverySample["verification"], boolean, DiscoverySample["source"],
];

const examples: Example[] = [
  ["Avery Quinn", "Head of Sales", "Blue Harbour Labs", "Software", "United States", "Austin", "51–200", "Verified", true, "apify"],
  ["Morgan Park", "Demand Generation Lead", "Elmbridge Works", "Manufacturing", "United Kingdom", "Leeds", "201–500", "Pending", true, "linkedin"],
  ["Riley Shah", "VP of Revenue", "Lakepoint Systems", "Software", "India", "Pune", "51–200", "Verified", true, "signalhire"],
  ["Jordan Lee", "Partnerships Director", "Asterline Health", "Healthcare", "Canada", "Toronto", "201–500", "Unverified", false, "apollo"],
  ["Casey Flores", "Sales Operations Lead", "Terrace Freight", "Logistics", "United States", "Denver", "51–200", "Pending", false, "companyenrich"],
  ["Taylor Brooks", "Head of Growth", "Glassleaf Studio", "Design", "Australia", "Melbourne", "11–50", "Verified", true, "apify"],
  ["Rowan Mehta", "Operations Director", "Oakframe Finance", "Finance", "India", "Mumbai", "201–500", "Pending", false, "signalhire"],
  ["Skyler Reed", "Chief Revenue Officer", "Windmere Digital", "Software", "United Kingdom", "London", "51–200", "Verified", true, "linkedin"],
  ["Alex Vega", "Sales Director", "Northtrail Retail", "Retail", "Canada", "Vancouver", "201–500", "Unverified", true, "apollo"],
  ["Dakota Chen", "Business Development Lead", "Atlas Vale Energy", "Energy", "Australia", "Perth", "51–200", "Pending", false, "companyenrich"],
  ["Jules Meyer", "Head of Partnerships", "Copperline Labs", "Software", "Germany", "Berlin", "11–50", "Verified", true, "apify"],
  ["Cameron Rao", "Revenue Operations Lead", "Pinegate Services", "Professional services", "India", "Bengaluru", "51–200", "Verified", true, "signalhire"],
];

const slug = (name: string) => name.toLowerCase().replaceAll(" ", "-");

export const SAMPLE_LEADS: DiscoverySample[] = examples.map(([person, jobTitle, company, industry, country, location, size, verification, enriched, source]) => ({
  person, jobTitle, company, industry, country, location, size, verification, enriched, source,
  website: `${slug(company)}.example`,
  email: `${slug(person)}@${slug(company)}.example`,
  linkedin: `linkedin.example/in/${slug(person)}`,
}));
