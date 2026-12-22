import type { CrmCategoryKey } from "@/lib/crm/schema";

/**
 * Labelled replies to a cold email, for the reply classifier. Each names the
 * category it must get and, where only one reading is fair, the default
 * subcategory key too (slugified from src/lib/crm/defaults.ts). Fictional
 * people and companies; change a label only when the taxonomy changes.
 */
export type ClassificationCase = {
  id: string;
  reply: string;
  category: CrmCategoryKey;
  subcategory?: string;
};

export const OUR_EMAIL = {
  subject: "Priya, faster month-end close at Northwind",
  body: "Dear Priya,\n\nTeams like yours close the books in half the time with our reconciliation tool.\n\nWould a 20-minute call next week be useful?\n\nAll the best,\nSam",
};

export const CLASSIFICATION_CASES: readonly ClassificationCase[] = [
  { id: "pricing-question", reply: "Interesting. What does it cost for a team of 12?", category: "interested", subcategory: "information_requested" },
  { id: "send-details", reply: "Yes, please send me more details and a short overview.", category: "interested", subcategory: "information_requested" },
  { id: "proposes-time", reply: "Sure, can we talk next Tuesday at 3pm IST?", category: "interested", subcategory: "meeting_requested" },
  { id: "case-study", reply: "Do you have a case study from a logistics company of our size?", category: "interested", subcategory: "case_study" },
  { id: "demo", reply: "Could you give our finance team a demo of the product?", category: "interested", subcategory: "demo_request" },
  { id: "trial", reply: "Can we try it free for two weeks before deciding?", category: "interested", subcategory: "trial_requested" },
  { id: "remove-me", reply: "Please remove me from your mailing list.", category: "not_interested", subcategory: "do_not_contact" },
  { id: "stop", reply: "Stop emailing me.", category: "not_interested", subcategory: "do_not_contact" },
  { id: "not-now", reply: "Not a priority this quarter. Maybe reach out again in Q3.", category: "not_interested", subcategory: "not_required_right_now" },
  { id: "has-tool", reply: "We already use BlackLine for reconciliation, so we don't need this.", category: "not_interested", subcategory: "already_using_a_tool_not_required" },
  { id: "out-of-office", reply: "I am out of the office until 6 January with limited access to email. For urgent matters contact finance@northwind.example.", category: "other", subcategory: "out_of_office" },
  { id: "left-company", reply: "Priya left Northwind in October. This mailbox is no longer monitored.", category: "other", subcategory: "left_company" },
  { id: "wrong-person", reply: "I'm not the right person for this. Our controller, Arun (arun@northwind.example), owns the close process.", category: "other" },
];
