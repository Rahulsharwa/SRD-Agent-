import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  baserowFiltersParam, describeRowFilter, EMPTY_ROW_FILTER, parseRowFilterInput, readStoredRowFilter, RowFilterError, unknownFilterFields,
} from "./rowFilter";

describe("row filter", () => {
  test("no input is every row", () => {
    assert.deepEqual(parseRowFilterInput(undefined), EMPTY_ROW_FILTER);
    assert.equal(baserowFiltersParam(EMPTY_ROW_FILTER), undefined);
  });

  test("the n8n example: Status contains Posted, limit 1", () => {
    const filter = parseRowFilterInput({ conditions: [{ field: " Status ", op: "contains", value: "Posted" }], limit: "1" });
    assert.deepEqual(filter, { match: "AND", conditions: [{ field: "Status", op: "contains", value: "Posted" }], limit: 1 });
    assert.deepEqual(JSON.parse(baserowFiltersParam(filter)!), {
      filter_type: "AND", filters: [{ field: "Status", type: "contains", value: "Posted" }],
    });
    assert.equal(describeRowFilter(filter), 'Status contains "Posted", first 1');
  });

  test("OR, and operators without a value drop it", () => {
    const filter = parseRowFilterInput({ match: "OR", conditions: [{ field: "A", op: "empty", value: "x" }, { field: "B", op: "equal", value: "" }] });
    assert.equal(filter.match, "OR");
    assert.equal(filter.conditions[0].value, "");
    assert.equal(filter.limit, null);
  });

  test("refuses what Baserow would not understand", () => {
    assert.throws(() => parseRowFilterInput({ conditions: [{ field: "A", op: "drop_table", value: "" }] }), RowFilterError);
    assert.throws(() => parseRowFilterInput({ conditions: [{ field: "", op: "equal", value: "" }] }), RowFilterError);
    assert.throws(() => parseRowFilterInput({ conditions: [{ field: "A", op: "contains", value: "  " }] }), RowFilterError);
    assert.throws(() => parseRowFilterInput({ limit: 0 }), RowFilterError);
    assert.throws(() => parseRowFilterInput({ limit: 501 }), RowFilterError);
    assert.throws(() => parseRowFilterInput({ conditions: "Status" }), RowFilterError);
  });

  test("a stored value that no longer parses reads as every row", () => {
    assert.deepEqual(readStoredRowFilter({ conditions: [{ op: "nope" }] }), EMPTY_ROW_FILTER);
  });

  test("names fields the table lacks", () => {
    const filter = parseRowFilterInput({ conditions: [{ field: "Status", op: "not_empty" }, { field: "Gone", op: "not_empty" }] });
    assert.deepEqual(unknownFilterFields(filter, ["Status", "Title"]), ["Gone"]);
  });
});
