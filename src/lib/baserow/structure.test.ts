import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { BLUEPRINTS, fieldSpec, kumaPrompts, type Blueprint, type BlueprintField } from "./blueprints";
import { documentedPromptBlocks, generatedPromptBlocks } from "./blueprints/doc";
import { typePhrase, wrap } from "./blueprints/kuma";
import type { BaserowFieldDetail } from "./client";
import { compareStructure, planFix, type LiveDatabase } from "./structure";

const ALL = Object.values(BLUEPRINTS);
const SYNCED = ALL.filter((b) => b.purpose !== "social");

describe("blueprints", () => {
  test("docs/baserow-cloud/kuma-prompts.md is generated from them (run scripts/generate-kuma-prompts.ts)", () => {
    const doc = readFileSync(new URL("../../../docs/baserow-cloud/kuma-prompts.md", import.meta.url), "utf8");
    const generated = generatedPromptBlocks();
    assert.deepEqual(documentedPromptBlocks(doc).slice(0, generated.length), generated);
  });

  test("names are unique, every link points at an earlier table, keys are stable", () => {
    for (const blueprint of ALL) {
      const names = blueprint.tables.map((t) => t.name);
      assert.equal(new Set(names).size, names.length, blueprint.purpose);
      assert.equal(new Set(blueprint.tables.map((t) => t.key)).size, names.length);
      blueprint.tables.forEach((table, index) => {
        assert.equal(new Set(table.fields.map((f) => f.name)).size, table.fields.length, `${table.name}: duplicate field`);
        assert.equal(new Set(table.fields.map((f) => f.key)).size, table.fields.length, `${table.name}: duplicate key`);
        for (const field of table.fields.filter((f) => f.link)) {
          const target = names.indexOf(field.link!.table);
          assert.ok(target >= 0, `${table.name}.${field.name} links to an unknown table`);
          assert.ok(target <= index, `${table.name}.${field.name} links to a table created after it`);
        }
      });
    }
  });

  test("every synced table starts with a required primary field and ends with the system fields", () => {
    for (const blueprint of SYNCED) {
      for (const table of blueprint.tables) {
        assert.equal(table.fields[0].required, true);
        const system = table.fields.filter((f) => f.system).map((f) => f.name);
        const tail = table.fields.slice(-system.length).map((f) => f.name);
        assert.deepEqual(tail, system, `${table.name}: system fields must come last`);
        assert.deepEqual(system, table.name === "Audit Log" ? ["AgentSDR ID", "Created At"] : ["AgentSDR ID", "AgentSDR Version", "Created At", "Updated At"]);
        assert.ok(table.fields.filter((f) => f.required).every((f) => f.system || f === table.fields[0] || f.name === "Email"));
      }
    }
  });

  test("Access is written by AgentSDR only; customers create rows only where plan §4 allows", () => {
    for (const table of BLUEPRINTS.access.tables) assert.deepEqual([table.direction, table.customerCreates], ["push", "no"]);
    const creates = Object.fromEntries([...BLUEPRINTS.leads_crm.tables, ...BLUEPRINTS.campaigns.tables].map((t) => [t.name, t.customerCreates]));
    assert.equal(creates["Leads"], "yes");
    assert.equal(creates["CRM Pipeline"], "validated");
    assert.equal(creates["Campaigns"], "draft");
    for (const name of ["Import History", "Enrollments", "Emails", "Replies", "Meetings", "Daily Analytics", "API Usage"]) assert.equal(creates[name], "no", name);
  });

  test("prompt phrases and wrapping", () => {
    const field = (extra: Partial<BlueprintField>): BlueprintField => ({ key: "k", name: "N", kind: "text", required: false, owner: "agentsdr", ...extra });
    assert.equal(typePhrase(field({ kind: "number", decimals: 0 })), "number (no decimals)");
    assert.equal(typePhrase(field({ kind: "number", decimals: 4 })), "number with 4 decimals");
    assert.equal(typePhrase(field({ kind: "multiple_select", options: [] })), "multiple select with no options yet");
    assert.equal(typePhrase(field({ kind: "link", link: { table: "Companies", multiple: false }, note: "one company per lead" })), 'link to table "Companies" (one company per lead)');
    assert.ok(wrap("word ".repeat(40)).split("\n").every((line) => line.length <= 78));
    assert.equal(kumaPrompts(BLUEPRINTS.social).length, 2);
  });

  test("a link's create request needs the linked table's id", () => {
    const company = BLUEPRINTS.leads_crm.tables.find((t) => t.name === "Leads")!.fields.find((f) => f.name === "Company")!;
    assert.throws(() => fieldSpec(company));
    assert.deepEqual(fieldSpec(company, 42), { name: "Company", type: "link_row", link_row_table_id: 42, has_related_field: true, link_row_multiple_relationships: false });
  });
});

/* ------------------------------------------------------- structure check */

/** A live database built exactly from a blueprint, with Baserow's reverse links; `tweak` breaks it. */
function liveFrom(blueprint: Blueprint, tweak: (db: LiveDatabase) => void = () => {}): LiveDatabase {
  let next = 100;
  const tables = blueprint.tables.map((t) => ({ id: ++next, name: t.name, fields: [] as BaserowFieldDetail[], rowCount: 0 }));
  const idOf = (name: string) => tables.find((t) => t.name === name)!.id;
  blueprint.tables.forEach((table, i) => {
    for (const [index, field] of table.fields.entries()) {
      const spec = fieldSpec(field, field.link ? idOf(field.link.table) : undefined) as Record<string, unknown>;
      const { select_options: options, ...rest } = spec as { select_options?: { value: string }[] } & Record<string, unknown>;
      delete rest.has_related_field;
      tables[i].fields.push({ id: ++next, primary: index === 0, ...rest, ...(options ? { select_options: options.map((o) => ({ id: ++next, value: o.value })) } : {}) } as BaserowFieldDetail);
      if (field.link) tables.find((t) => t.name === field.link!.table)!.fields.push({ id: ++next, name: table.name, type: "link_row", link_row_table_id: tables[i].id });
    }
  });
  const database = { id: 9, name: blueprint.databaseName ?? "", tables };
  tweak(database);
  return database;
}
const none = { tables: new Map<string, number>(), fields: new Map<string, number>() };
const field = (db: LiveDatabase, table: string, name: string) => db.tables.find((t) => t.name === table)!.fields.find((f) => f.name === name)!;
const drop = (db: LiveDatabase, table: string, name: string) => {
  const t = db.tables.find((x) => x.name === table)!;
  t.fields = t.fields.filter((f) => f.name !== name);
};

describe("structure check", () => {
  test("a database built from the blueprint is OK, and Baserow's reverse links are related, not extra", () => {
    for (const blueprint of SYNCED) {
      const result = compareStructure(blueprint, liveFrom(blueprint), none);
      assert.equal(result.status, "ok", blueprint.purpose);
      assert.equal(result.counts.missing + result.counts.wrong + result.counts.compatible, 0);
      assert.ok(result.tables.every((t) => t.extras.every((e) => e.related)));
      assert.deepEqual(planFix(blueprint, result), { actions: [], skipped: [] });
    }
  });

  test("what Kuma got wrong in the real workspaces: classified, and the fix plan converts empty tables only", () => {
    const live = liveFrom(BLUEPRINTS.leads_crm, (db) => {
      Object.assign(field(db, "Leads", "Email"), { type: "text" });
      Object.assign(field(db, "Leads", "Created At"), { type: "text" });
      Object.assign(field(db, "Leads", "Company"), { link_row_multiple_relationships: true });
      drop(db, "Leads", "Tags");
      db.tables.find((t) => t.name === "Leads")!.rowCount = 12;
      Object.assign(field(db, "Suppressions", "Email"), { type: "text" });
      db.tables.find((t) => t.name === "Companies")!.fields.push({ id: 9999, name: "Their own field", type: "text" });
    });
    const result = compareStructure(BLUEPRINTS.leads_crm, live, none);
    const leads = result.tables.find((t) => t.key === "leads")!;
    const status = (k: string) => leads.fields.find((f) => f.key === k)!.status;
    assert.equal(status("email"), "compatible");
    assert.equal(status("created_at"), "wrong_type");
    assert.equal(status("company"), "compatible");
    assert.equal(status("tags"), "missing");
    assert.equal(result.status, "missing_fields");
    const extras = result.tables.find((t) => t.key === "companies")!.extras;
    assert.deepEqual(extras.filter((e) => !e.related), [{ id: 9999, name: "Their own field", type: "text", related: false }]);
    assert.deepEqual(extras.filter((e) => e.related).map((e) => e.name), ["Leads"]);

    const plan = planFix(BLUEPRINTS.leads_crm, result);
    const changed = plan.actions.map((a) => `${a.kind}:${a.kind === "create_database" ? "" : `${a.table}.${"field" in a ? a.field : ""}`}`);
    assert.ok(changed.includes("create_field:leads.tags"));
    assert.ok(changed.includes("change_type:leads.created_at"), "timestamps are computed: safe on a table with rows");
    assert.ok(changed.includes("change_type:leads.company"), "one link per row keeps existing links");
    assert.ok(changed.includes("change_type:suppressions.email"), "empty table: safe");
    assert.ok(!changed.includes("change_type:leads.email"), "a field holding data is never converted");
    assert.deepEqual(plan.skipped.map((s) => s.field), ["email"]);
  });

  test("a required field missing or of the wrong type breaks its table; an option missing does not", () => {
    const broken = compareStructure(BLUEPRINTS.access, liveFrom(BLUEPRINTS.access, (db) => {
      Object.assign(field(db, "Connections", "AgentSDR Version"), { type: "text" });
    }), none);
    assert.equal(broken.tables[0].status, "broken");
    assert.equal(broken.status, "broken");
    const options = compareStructure(BLUEPRINTS.access, liveFrom(BLUEPRINTS.access, (db) => {
      const status = field(db, "Connections", "Status");
      status.select_options = status.select_options!.filter((o) => o.value !== "Rotating");
    }), none);
    const f = options.tables[0].fields.find((x) => x.key === "status")!;
    assert.deepEqual([f.status, f.missingOptions], ["missing_options", ["Rotating"]]);
    assert.equal(options.status, "missing_fields");
    const [action] = planFix(BLUEPRINTS.access, options).actions;
    assert.deepEqual(action.kind === "add_options" && action.options, ["Rotating"]);
  });

  test("decimals and dates: more places and adding a time are lossless; the reverse is not", () => {
    const more = compareStructure(BLUEPRINTS.campaigns, liveFrom(BLUEPRINTS.campaigns, (db) => {
      Object.assign(field(db, "API Usage", "Cost USD"), { number_decimal_places: 2 });
      Object.assign(field(db, "Emails", "Sent At"), { date_include_time: false });
      Object.assign(field(db, "Daily Analytics", "Date"), { date_include_time: true });
      for (const t of db.tables) t.rowCount = 5;
    }), none);
    const plan = planFix(BLUEPRINTS.campaigns, more);
    const kinds = plan.actions.map((a) => ("field" in a ? a.field : ""));
    assert.ok(kinds.includes("cost_usd"));
    assert.ok(kinds.includes("sent_at"));
    assert.deepEqual(plan.skipped.map((s) => s.field), ["date"]);
  });

  test("renamed tables and fields are found by their registered ids", () => {
    const live = liveFrom(BLUEPRINTS.access, (db) => {
      const t = db.tables.find((x) => x.name === "Audit Log")!;
      t.name = "Log";
      field(db, "Log", "Actor").name = "Who";
    });
    const auditId = live.tables.find((t) => t.name === "Log")!.id;
    const actorId = field(live, "Log", "Who").id;
    const unknown = compareStructure(BLUEPRINTS.access, live, none);
    assert.equal(unknown.tables.find((t) => t.key === "audit_log")!.status, "missing");
    const known = compareStructure(BLUEPRINTS.access, live, { tables: new Map([["audit_log", auditId]]), fields: new Map([["audit_log/actor", actorId]]) });
    const audit = known.tables.find((t) => t.key === "audit_log")!;
    assert.deepEqual([audit.status, audit.actualName], ["ok", "Log"]);
    assert.equal(audit.fields.find((f) => f.key === "actor")!.actualName, "Who");
  });

  test("no database: everything is planned in order — database, tables, plain fields, links, primary conversions", () => {
    const result = compareStructure(BLUEPRINTS.campaigns, null, none);
    assert.equal(result.status, "missing");
    const plan = planFix(BLUEPRINTS.campaigns, result);
    const kinds = plan.actions.map((a) => a.kind);
    assert.equal(kinds[0], "create_database");
    assert.equal(kinds.filter((k) => k === "create_table").length, BLUEPRINTS.campaigns.tables.length);
    const firstLink = plan.actions.findIndex((a) => a.kind === "create_field" && a.field === "campaign");
    const lastPlain = plan.actions.map((a, i) => (a.kind === "create_field" && a.field === "api_usage" ? i : -1));
    assert.ok(firstLink > kinds.lastIndexOf("create_table"));
    assert.ok(lastPlain.every((i) => i < firstLink));
    const primary = plan.actions.find((a) => a.kind === "change_type" && a.table === "comments");
    assert.ok(primary, "Comments' long-text primary field is converted after the table is made");
  });

  test("Social Media is never fixed from here", () => {
    const result = compareStructure(BLUEPRINTS.social, null, none);
    assert.deepEqual(planFix(BLUEPRINTS.social, result), { actions: [], skipped: [] });
  });
});
