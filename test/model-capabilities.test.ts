import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  parseModelVersion,
  atLeast,
  getModelCapabilities,
  resolveThinkingLevel,
  unsupportedModelMessage,
} from "../src/model-capabilities";
import defaultModels from "../src/models.json";

describe("parseModelVersion", () => {
  test("reads major.minor from every current id shape", () => {
    const cases: Array<[string, number, number]> = [
      ["gemini-helium", 4, 0],
      ["gemini-helium-001", 4, 0],
      [" Gemini-Helium ", 4, 0],
      ["gemini-helium-cyber-permissive", 4, 0],
      ["gemini-4-neon", 4, 0],
      ["gemini-4-neon-001", 4, 0],
      [" Gemini-4-Neon ", 4, 0],
      ["gemini-3.8-flash", 3, 8],
      ["gemini-3.7-flash", 3, 7],
      ["gemini-3.5-flash-lite", 3, 5],
      ["gemini-3.1-pro-preview", 3, 1],
      ["gemini-3-flash-preview", 3, 0],
      ["gemini-3-pro-image", 3, 0],
      ["gemini-2.5-flash", 2, 5],
      ["gemini-2.0-flash-001", 2, 0],
    ];
    for (const [id, major, minor] of cases) {
      assert.deepEqual(parseModelVersion(id), { major, minor }, id);
    }
  });

  test("returns null for ids it cannot read", () => {
    assert.equal(parseModelVersion("text-bison"), null);
    assert.equal(parseModelVersion("gemini-pro"), null);
    assert.equal(parseModelVersion("gemini-helium2"), null);
  });

  test("keeps 3.10 above 3.8 instead of comparing as text", () => {
    const v310 = parseModelVersion("gemini-3.10-flash")!;
    const v38 = parseModelVersion("gemini-3.8-flash")!;
    assert.ok(v310.minor > v38.minor);
  });
});

describe("atLeast", () => {
  test("compares across major and minor", () => {
    assert.equal(atLeast(parseModelVersion("gemini-3.8-flash"), 3), true);
    assert.equal(atLeast(parseModelVersion("gemini-2.5-flash"), 3), false);
    assert.equal(atLeast(parseModelVersion("gemini-2.5-flash"), 2, 5), true);
    assert.equal(atLeast(parseModelVersion("gemini-2.0-flash-001"), 2, 5), false);
    assert.equal(atLeast(null, 2), false);
  });
});

describe("getModelCapabilities", () => {
  test("supports Gemini 3 and newer", () => {
    for (const id of [
      "gemini-3-flash-preview",
      "gemini-3.1-pro-preview",
      "gemini-3.5-flash",
      "gemini-3.8-flash",
    ]) {
      const caps = getModelCapabilities(id);
      assert.equal(caps.isSupported, true, id);
      assert.equal(caps.supportsThinking, true, id);
    }
  });

  test("rejects the retired Gemini 2.x family", () => {
    for (const id of ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash-001"]) {
      const caps = getModelCapabilities(id);
      assert.equal(caps.isSupported, false, id);
      assert.equal(caps.supportsThinking, false, id);
    }
  });

  test("rejects ids it cannot parse", () => {
    assert.equal(getModelCapabilities("text-bison").isSupported, false);
    assert.equal(getModelCapabilities("gemini-pro").isSupported, false);
  });

  test("image models are supported but never claim thinking", () => {
    for (const id of [
      "gemini-3-pro-image",
      "gemini-3.1-flash-image",
      "gemini-3.1-flash-lite-image",
    ]) {
      const caps = getModelCapabilities(id);
      assert.equal(caps.isSupported, true, id);
      assert.equal(caps.isImage, true, id);
      assert.equal(caps.supportsThinking, false, id);
    }
  });

  test("does not mistake other models for image models", () => {
    assert.equal(getModelCapabilities("gemini-3.8-flash").isImage, false);
    assert.equal(getModelCapabilities("gemini-3.5-transcribe").isImage, false);
  });

  test("detects pro and lite as whole segments", () => {
    assert.equal(getModelCapabilities("gemini-3.1-pro-preview").isPro, true);
    assert.equal(getModelCapabilities("gemini-3.5-flash-lite").isLite, true);
    assert.equal(getModelCapabilities("gemini-3.8-flash").isPro, false);
    assert.equal(getModelCapabilities("gemini-3.8-flash").isLite, false);
  });

  test("applies Gemini 3 MINIMAL thinking level rules per model", () => {
    for (const id of [
      "gemini-3.1-pro-preview",
      "gemini-3.7-flash",
      "gemini-3.8-flash",
      "gemini-3.8-flash-cyber",
    ]) {
      const caps = getModelCapabilities(id);
      assert.equal(caps.supportsMinimalThinkingLevel, false, id);
      assert.equal(resolveThinkingLevel("none", caps), "LOW", id);
      assert.equal(resolveThinkingLevel("minimal", caps), "LOW", id);
    }

    for (const id of [
      "gemini-3.6-flash",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-3-flash-preview",
    ]) {
      const caps = getModelCapabilities(id);
      assert.equal(caps.supportsMinimalThinkingLevel, true, id);
      assert.equal(resolveThinkingLevel("none", caps), "MINIMAL", id);
      assert.equal(resolveThinkingLevel("minimal", caps), "MINIMAL", id);
    }
  });

  test("applies Gemini 3 penalty, candidateCount and sampling rules per model", () => {
    for (const id of [
      "gemini-3.5-flash-lite",
      "gemini-3.6-flash",
      "gemini-3.7-flash",
      "gemini-3.8-flash",
      "gemini-3.8-flash-cyber",
    ]) {
      const caps = getModelCapabilities(id);
      assert.equal(caps.supportsPenalties, false, id);
      assert.equal(caps.supportsCandidateCount, true, id);
      assert.equal(caps.supportsSampling, true, id);
      assert.equal(caps.supportsXHighThinkingLevel, false, id);
    }

    for (const id of [
      "gemini-3.5-flash",
      "gemini-3.1-flash-lite",
      "gemini-3.1-pro-preview",
      "gemini-3-flash-preview",
    ]) {
      const caps = getModelCapabilities(id);
      assert.equal(caps.supportsPenalties, true, id);
      assert.equal(caps.supportsCandidateCount, true, id);
      assert.equal(caps.supportsSampling, true, id);
      assert.equal(caps.supportsXHighThinkingLevel, false, id);
    }
  });

  test("matches -001 version snapshots and mixed case without breaking cyber variants", () => {
    const heliumSnap = getModelCapabilities("gemini-helium-001");
    assert.equal(heliumSnap.isSupported, true);
    assert.equal(heliumSnap.supportsMinimalThinkingLevel, true);
    assert.equal(heliumSnap.supportsPenalties, false);
    assert.equal(heliumSnap.supportsSampling, false);
    assert.equal(heliumSnap.supportsCandidateCount, false);
    assert.equal(heliumSnap.supportsXHighThinkingLevel, true);

    const heliumMixed = getModelCapabilities("Gemini-Helium-002");
    assert.equal(heliumMixed.supportsMinimalThinkingLevel, true);
    assert.equal(heliumMixed.supportsCandidateCount, false);
    assert.equal(heliumMixed.supportsXHighThinkingLevel, true);

    const heliumCyberSnap = getModelCapabilities("gemini-helium-cyber-permissive-001");
    assert.equal(heliumCyberSnap.supportsMinimalThinkingLevel, true);
    assert.equal(heliumCyberSnap.supportsCandidateCount, false);
    assert.equal(heliumCyberSnap.supportsXHighThinkingLevel, true);

    const neonSnap = getModelCapabilities("gemini-4-neon-001");
    assert.equal(neonSnap.supportsMinimalThinkingLevel, false);
    assert.equal(neonSnap.supportsPenalties, false);
    assert.equal(neonSnap.supportsSampling, false);
    assert.equal(neonSnap.supportsCandidateCount, false);
    assert.equal(neonSnap.supportsXHighThinkingLevel, true);

    const neonMixed = getModelCapabilities("Gemini-4-Neon-002");
    assert.equal(neonMixed.supportsCandidateCount, false);
    assert.equal(neonMixed.supportsXHighThinkingLevel, true);

    const carbonSnap = getModelCapabilities("gemini-4-carbon-001");
    assert.equal(carbonSnap.supportsCandidateCount, false);
    assert.equal(carbonSnap.supportsXHighThinkingLevel, false);

    const neonCyberSnap = getModelCapabilities("gemini-4-neon-cyber-permissive-001");
    assert.equal(neonCyberSnap.supportsCandidateCount, false);
    assert.equal(neonCyberSnap.supportsXHighThinkingLevel, true);

    const flash38Snap = getModelCapabilities("gemini-3.8-flash-001");
    assert.equal(flash38Snap.supportsMinimalThinkingLevel, false);
    assert.equal(flash38Snap.supportsPenalties, false);
    assert.equal(flash38Snap.supportsCandidateCount, true);

    const flash37Snap = getModelCapabilities("gemini-3.7-flash-001");
    assert.equal(flash37Snap.supportsMinimalThinkingLevel, false);
    assert.equal(flash37Snap.supportsPenalties, false);

    const flash38CyberSnap = getModelCapabilities("gemini-3.8-flash-cyber-001");
    assert.equal(flash38CyberSnap.supportsMinimalThinkingLevel, false);
    assert.equal(flash38CyberSnap.supportsPenalties, false);

    const lite35Snap = getModelCapabilities("gemini-3.5-flash-lite-001");
    assert.equal(lite35Snap.isLite, true);
    assert.equal(lite35Snap.supportsMinimalThinkingLevel, true);
    assert.equal(lite35Snap.supportsPenalties, false);

    const imgSnap = getModelCapabilities("gemini-3.1-flash-image-001");
    assert.equal(imgSnap.isImage, true);
    assert.equal(imgSnap.supportsThinking, false);
  });

  test("Gemini 4 Helium, Neon, Hydrogen, Carbon and Argon apply their documented restrictions without changing future models", () => {
    for (const model of [
      "gemini-helium",
      "gemini-helium-cyber-permissive",
      "gemini-4-neon",
      "gemini-4-neon-cyber-permissive",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "gemini-4-carbon-cyber-permissive",
      "gemini-4-argon",
      "gemini-4-argon-cyber-permissive",
    ]) {
      const caps = getModelCapabilities(model);
      const floor = model.startsWith("gemini-helium") ? "MINIMAL" : "LOW";
      assert.equal(caps.isSupported, true, model);
      assert.equal(caps.supportsThinking, true, model);
      assert.equal(caps.supportsMinimalThinkingLevel, floor === "MINIMAL", model);
      assert.equal(caps.supportsPenalties, false, model);
      assert.equal(caps.supportsSampling, false, model);
      assert.equal(caps.supportsCandidateCount, false, model);
      assert.equal(resolveThinkingLevel("none", caps), floor, model);
      assert.equal(resolveThinkingLevel("minimal", caps), floor, model);
      assert.equal(resolveThinkingLevel("medium", caps), "MEDIUM", model);
      assert.equal(resolveThinkingLevel("high", caps), "HIGH", model);
      const top = /^gemini-(helium|4-(neon|hydrogen))/.test(model) ? "XHIGH" : "HIGH";
      assert.equal(caps.supportsXHighThinkingLevel, top === "XHIGH", model);
      assert.equal(resolveThinkingLevel("xhigh", caps), top, model);
      assert.equal(resolveThinkingLevel("max", caps), top, model);
    }
    assert.equal(getModelCapabilities("gemini-4-flash").supportsXHighThinkingLevel, false);
    assert.equal(getModelCapabilities("gemini-4-flash").supportsSampling, true);
    assert.equal(getModelCapabilities("gemini-3.8-flash").supportsCandidateCount, true);
  });

  test("a future major version is supported without a code change", () => {
    const caps = getModelCapabilities("gemini-4-flash");
    assert.equal(caps.isSupported, true);
    assert.equal(caps.supportsThinking, true);
  });
});

describe("unsupportedModelMessage", () => {
  test("names the retired family and points callers to Gemini 3 and 4 models", () => {
    const msg = unsupportedModelMessage("gemini-2.5-pro");
    assert.match(msg, /2\.x family/);
    assert.match(msg, /end of life/);
    assert.match(msg, /Use Gemini 3 and 4 models/);
    assert.doesNotMatch(msg, /Gemini 3\.x/);
  });

  test("falls back to a generic Gemini 3 and 4 message for unparseable ids", () => {
    const msg = unsupportedModelMessage("text-bison");
    assert.match(msg, /Unrecognised model/);
    assert.match(msg, /serves Gemini 3 and 4 models/);
    assert.doesNotMatch(msg, /Gemini 3\.x/);
  });
});

describe("resolveThinkingLevel", () => {
  const flash38 = getModelCapabilities("gemini-3.8-flash");
  const flash37 = getModelCapabilities("gemini-3.7-flash");
  const pro31 = getModelCapabilities("gemini-3.1-pro-preview");

  test("maps every documented reasoning_effort value", () => {
    assert.equal(resolveThinkingLevel("none", pro31), "LOW");
    assert.equal(resolveThinkingLevel("minimal", pro31), "LOW");
    assert.equal(resolveThinkingLevel("low", pro31), "LOW");
    assert.equal(resolveThinkingLevel("medium", pro31), "MEDIUM");
    assert.equal(resolveThinkingLevel("high", pro31), "HIGH");
  });

  test("folds xhigh and max into HIGH where XHIGH is not accepted", () => {
    assert.equal(resolveThinkingLevel("xhigh", pro31), "HIGH");
    assert.equal(resolveThinkingLevel("max", pro31), "HIGH");
  });

  test("is case-insensitive", () => {
    assert.equal(resolveThinkingLevel("HIGH", pro31), "HIGH");
  });

  test("clamps MINIMAL to LOW where MINIMAL is rejected", () => {
    for (const caps of [flash38, flash37]) {
      assert.equal(resolveThinkingLevel("none", caps), "LOW");
      assert.equal(resolveThinkingLevel("minimal", caps), "LOW");
      assert.equal(resolveThinkingLevel("medium", caps), "MEDIUM");
    }
  });

  test("ignores values that are not thinking levels", () => {
    assert.equal(resolveThinkingLevel("extreme", pro31), undefined);
    assert.equal(resolveThinkingLevel("", pro31), undefined);
    assert.equal(resolveThinkingLevel(undefined, pro31), undefined);
    assert.equal(resolveThinkingLevel(123 as unknown as string, pro31), undefined);
  });
});

describe("bundled model list", () => {
  test("every id parses to a known version", () => {
    for (const id of [
      ...defaultModels.vertex_models,
      ...defaultModels.vertex_express_models,
    ]) {
      assert.notEqual(parseModelVersion(id), null, id);
    }
  });

  test("includes Gemini 4 Helium, Neon, Hydrogen, Carbon and Argon alongside the GA Gemini 3 flash series", () => {
    for (const id of [
      "gemini-helium",
      "gemini-4-neon",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "gemini-4-argon",
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash",
    ]) {
      assert.ok(defaultModels.vertex_models.includes(id), `missing ${id}`);
      assert.ok(defaultModels.vertex_express_models.includes(id), `missing express ${id}`);
    }
  });

  test("lists only supported Gemini 3+ models", () => {
    for (const id of [
      ...defaultModels.vertex_models,
      ...defaultModels.vertex_express_models,
    ]) {
      assert.equal(getModelCapabilities(id).isSupported, true, `${id} is retired`);
    }
  });

  test("has no duplicates", () => {
    for (const list of [
      defaultModels.vertex_models,
      defaultModels.vertex_express_models,
    ]) {
      assert.equal(new Set(list).size, list.length);
    }
  });
});
