import { Logger, LogLevels } from "../index.js";
import { Settings, SettingsConflictError } from "./settings.js";

describe("Settings", () => {
  // Settings' registration/override cache is a module-level singleton shared across every
  // test in this file — reusing a literal name across tests would make them see each
  // other's registrations. Every test picks a fresh, never-before-seen name instead.
  let counter = 0;
  function freshName(label: string): string {
    return `${label}-${++counter}`;
  }

  afterEach(() => {
    Settings.testClear();
    Settings.clearTestRunnerParameters();
  });

  describe("full form — register and resolve", () => {
    it("resolves the given defaultValue when no other source is configured", () => {
      const name = freshName("Setting");
      const result = Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      expect(result.value).toBe("fallback");
      expect(result.source).toBe("Default value");
    });

    it("resolves from the named env var ahead of defaultValue", () => {
      const name = freshName("Setting");
      const envName = `SETTINGS_SPEC_ENV_${++counter}`;
      process.env[envName] = "from-env";
      try {
        const result = Settings.get<string>(LogLevels.TestInformation, name, { processEnvName: envName, defaultValue: "fallback" }, "perTest");
        expect(result.value).toBe("from-env");
      } finally {
        delete process.env[envName];
      }
    });

    it("applies cast to the resolved value, regardless of which source produced it", () => {
      const name = freshName("Setting");
      const result = Settings.get<number>(LogLevels.TestInformation, name, {
        defaultValue: 21,
        cast: (raw) => Number(raw) * 2,
      }, "perTest");
      expect(result.value).toBe(42);
    });

    it("propagates whatever cast itself throws", () => {
      const name = freshName("Setting");
      expect(() =>
        Settings.get<number>(LogLevels.TestInformation, name, {
          defaultValue: 1,
          cast: () => { throw new Error("cast rejected this value"); },
        }, "perTest")
      ).toThrow("cast rejected this value");
    });
  });

  describe("name-only form — resolve an already-registered recipe", () => {
    it("resolves using the registered recipe", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      expect(Settings.get<string>(name).value).toBe("fallback");
    });

    it("is case-insensitive", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      expect(Settings.get<string>(name.toUpperCase()).value).toBe("fallback");
    });

    it("merges per-call overrides onto the registered recipe without mutating it", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      expect(Settings.get<string>(name, { defaultValue: "overridden" }).value).toBe("overridden");
      expect(Settings.get<string>(name).value).toBe("fallback");
    });

    it("throws if nothing was ever registered under the name", () => {
      expect(() => Settings.get(freshName("NeverRegistered"))).toThrow(/no setting registered under name/);
    });
  });

  describe("re-registering an already-registered name", () => {
    it("is a silent no-op when sources are identical", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      expect(() => Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest")).not.toThrow();
      expect(Settings.get<string>(name).value).toBe("fallback");
    });

    it("throws SettingsConflictError, carrying the original scope, when sources differ", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "first" }, "perTest");
      let caught: unknown;
      try {
        Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "second" }, "perTest");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SettingsConflictError);
      expect((caught as SettingsConflictError).scope).toBe("perTest");
    });

    it("compares cast by reference, not structurally — two different functions always conflict even if behaviourally identical", () => {
      const name = freshName("Setting");
      Settings.get<number>(LogLevels.TestInformation, name, { defaultValue: 1, cast: (raw) => Number(raw) }, "perTest");
      expect(() =>
        Settings.get<number>(LogLevels.TestInformation, name, { defaultValue: 1, cast: (raw) => Number(raw) }, "perTest")
      ).toThrow(SettingsConflictError);
    });
  });

  describe("testOverride / clearTestOverride", () => {
    it("forces the value, skipping resolution entirely, for both forms", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      Settings.testOverride(name, "forced");
      expect(Settings.get<string>(name).value).toBe("forced");
      expect(Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest").value).toBe("forced");
    });

    it("works even when the name was never registered", () => {
      const name = freshName("NeverRegistered");
      Settings.testOverride(name, "forced");
      expect(Settings.get<string>(name).value).toBe("forced");
    });

    it("skips the registration-conflict check while an override is active", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "first" }, "perTest");
      Settings.testOverride(name, "forced");
      expect(() => Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "second" }, "perTest")).not.toThrow();
      expect(Settings.get<string>(name).value).toBe("forced");
    });

    it("clearTestOverride removes just that one override, falling back to the real recipe", () => {
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      Settings.testOverride(name, "forced");
      Settings.clearTestOverride(name);
      expect(Settings.get<string>(name).value).toBe("fallback");
    });

    it("clearTestOverride is a no-op when there is no override", () => {
      const name = freshName("NeverOverridden");
      expect(() => Settings.clearTestOverride(name)).not.toThrow();
    });
  });

  describe("testClear", () => {
    it("deletes a perTest registration entirely — a later name-only call throws", () => {
      const name = freshName("PerTestSetting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perTest");
      Settings.testClear();
      expect(() => Settings.get<string>(name)).toThrow(/no setting registered under name/);
    });

    it("leaves a perSuite registration in place — a later name-only call still resolves", () => {
      const name = freshName("PerSuiteSetting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perSuite");
      Settings.testClear();
      expect(Settings.get<string>(name).value).toBe("fallback");
    });

    it("removes an active override on a perSuite setting, falling back to its real recipe", () => {
      const name = freshName("PerSuiteSetting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "fallback" }, "perSuite");
      Settings.testOverride(name, "forced");
      Settings.testClear();
      expect(Settings.get<string>(name).value).toBe("fallback");
    });

    it("does not touch the current test-runner-parameters binding", () => {
      Settings.setTestRunnerParameters({ sourceName: "test", parameters: { foo: "bar" } });
      Settings.testClear();
      const name = freshName("Setting");
      const result = Settings.get<string>(LogLevels.TestInformation, name, { testRunnerParameterName: "$.foo", defaultValue: "fallback" }, "perTest");
      expect(result.value).toBe("bar");
    });
  });

  describe("setTestRunnerParameters / clearTestRunnerParameters", () => {
    it("binds the object testRunnerParameterName resolves against", () => {
      Settings.setTestRunnerParameters({ sourceName: "World", parameters: { eaTest: { apiUrl: "http://example.test" } } });
      const name = freshName("Setting");
      const result = Settings.get<string>(LogLevels.TestInformation, name, { testRunnerParameterName: "$.eaTest.apiUrl" }, "perTest");
      expect(result.value).toBe("http://example.test");
      expect(result.source).toBe("World 'eaTest.apiUrl'");
    });

    it("clearTestRunnerParameters unbinds it — a later testRunnerParameterName-sourced call falls back to default", () => {
      Settings.setTestRunnerParameters({ sourceName: "World", parameters: { eaTest: { apiUrl: "http://example.test" } } });
      Settings.clearTestRunnerParameters();
      const name = freshName("Setting");
      const result = Settings.get<string>(LogLevels.TestInformation, name, { testRunnerParameterName: "$.eaTest.apiUrl", defaultValue: "fallback" }, "perTest");
      expect(result.value).toBe("fallback");
    });

    it("is independent of testClear — a binding set before testClear() survives it", () => {
      Settings.setTestRunnerParameters({ sourceName: "World", parameters: { eaTest: { apiUrl: "http://example.test" } } });
      Settings.testClear();
      const name = freshName("Setting");
      const result = Settings.get<string>(LogLevels.TestInformation, name, { testRunnerParameterName: "$.eaTest.apiUrl" }, "perTest");
      expect(result.value).toBe("http://example.test");
    });
  });

  // Logger can never import Settings back (CLAUDE.md's isolation rule — doing so would
  // risk a logging-resolution cycle), so it can't pull its own configuration the way
  // Detokeniser.delimiter's getter pulls its. These five names are the one deliberate
  // exception: Settings pushes straight into the matching Logger property itself whenever
  // one of them resolves. No registration is required for this push to fire — it's keyed
  // purely by name, independent of whether anything has registered a recipe for it yet.
  describe("pushes 'Log Level' etc. straight into Logger", () => {
    afterEach(() => {
      Logger.loggingLevel = "Framework Debug";
      Logger.maxLines = 55;
      Logger.logToConsole = false;
      Logger.panicMode = false;
      Logger.throwErrorIfLogOutputFails = false;
    });

    it("pushes on a full-form resolve, even with no prior registration", () => {
      Settings.get<string>(LogLevels.TestInformation, "Log Level", { defaultValue: "Test Debug" }, "perSuite");
      expect(Logger.loggingLevel).toBe(Logger.Levels.TestDebug);
    });

    it("pushes on every one of the five Logger-owned names", () => {
      Settings.get<number>(LogLevels.TestInformation, "Log Max Lines per message", { defaultValue: 99 }, "perSuite");
      expect(Logger.maxLines).toBe(99);

      Settings.get<boolean>(LogLevels.TestInformation, "Log output to console", { defaultValue: true }, "perSuite");
      expect(Logger.logToConsole).toBe(true);

      Settings.get<boolean>(LogLevels.TestInformation, "Log panic mode", { defaultValue: true }, "perSuite");
      expect(Logger.panicMode).toBe(true);

      Settings.get<boolean>(LogLevels.TestInformation, "Log abort test if fails", { defaultValue: true }, "perSuite");
      expect(Logger.throwErrorIfLogOutputFails).toBe(true);
    });

    it("pushes the cast value (not the raw override) when an override is forced directly via testOverride", () => {
      // Same defaultValue as the "no prior registration" test above — 'Log Level' is
      // 'perSuite'-scoped, so its registration survives testClear() between tests in this
      // file; re-registering here with a *different* defaultValue would be a genuine
      // SettingsConflictError, not a test-isolation bug to work around.
      Settings.get<string>(LogLevels.TestInformation, "Log Level", { defaultValue: "Test Debug" }, "perSuite");
      Settings.testOverride("Log Level", "Warning");
      Settings.get<string>("Log Level");
      expect(Logger.loggingLevel).toBe(Logger.Levels.Warning);
    });

    it("leaves every other setting name alone — the push is keyed by name, not fired for just anything", () => {
      const before = Logger.loggingLevel;
      const name = freshName("Setting");
      Settings.get<string>(LogLevels.TestInformation, name, { defaultValue: "Test Debug" }, "perTest");
      expect(Logger.loggingLevel).toBe(before);
    });
  });
});
