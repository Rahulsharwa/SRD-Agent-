import { accessBlueprint } from "./access";
import { campaignsBlueprint } from "./campaigns";
import { leadsCrmBlueprint } from "./leadsCrm";
import { socialBlueprint } from "./social";
import type { Blueprint, BlueprintPurpose } from "./types";

export * from "./types";
export { kumaPrompts, type KumaPrompt } from "./kuma";

/** Every blueprint, by the workspace purpose it describes. */
export const BLUEPRINTS: Record<BlueprintPurpose, Blueprint> = {
  access: accessBlueprint,
  leads_crm: leadsCrmBlueprint,
  campaigns: campaignsBlueprint,
  social: socialBlueprint,
};

export const BLUEPRINT_PURPOSES = Object.keys(BLUEPRINTS) as BlueprintPurpose[];

export const isBlueprintPurpose = (value: string): value is BlueprintPurpose => value in BLUEPRINTS;
