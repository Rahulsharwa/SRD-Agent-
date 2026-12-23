/**
 * The package's input fixtures per V2 agent, by campaign type: the editor's
 * sample records and the publish gate's test set. Fixture data runs only as
 * a preview (`context.fixture` true, never sendable).
 */
import type { V2AgentId } from "./agents";
import researchInput from "./agent-01/example-input.json";
import firstTouchInput from "./agent-02/example-input.json";
import followUpInput from "./agent-03/example-input.json";
import replyInput from "./agent-04/example-input.json";
import imtex from "./examples/imtex-first-input.json";
import christmas from "./examples/christmas-first-input.json";
import optOut from "./examples/opt-out-input.json";
import booking from "./examples/booking-request-input.json";

export type V2Fixture = { key: string; label: string; record: Record<string, unknown> };

const corporate = (record: object): V2Fixture[] => [{ key: "corporate", label: "Corporate (package example)", record: record as Record<string, unknown> }];
const event: V2Fixture = { key: "event", label: "Event (IMTEX)", record: imtex as Record<string, unknown> };
const occasion: V2Fixture = { key: "occasion", label: "Occasion (Christmas)", record: christmas as Record<string, unknown> };

export const V2_FIXTURES: Record<V2AgentId, V2Fixture[]> = {
  v2Research: [...corporate(researchInput), event, occasion],
  // Agent 05 writes from the same record as the first touch (stage 0, research attached).
  v2Sequence: [...corporate(firstTouchInput), event, occasion],
  v2FirstTouch: [...corporate(firstTouchInput), event, occasion],
  v2FollowUp: corporate(followUpInput),
  v2Reply: [...corporate(replyInput), { key: "opt-out", label: "Opt-out reply", record: optOut as Record<string, unknown> },
    { key: "booking", label: "Booking request", record: booking as Record<string, unknown> }],
};
