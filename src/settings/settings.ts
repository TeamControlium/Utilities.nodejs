import { Log, LogLevel, LogLevels, Utils, SettingResult, TestRunnerParameters } from "../index.js";

/**
 * How long a registered setting's recipe (its {@link SettingSources}) survives.
 * `'perTest'` — deleted by {@link Settings.testClear}, so the next test must re-register
 * from scratch. `'perSuite'` — survives {@link Settings.testClear} (only an active
 * {@link Settings.testOverride} on it is removed); meant for a recipe supplied once, at
 * module load or suite start, never re-supplied per test.
 */
export type SettingsScope = "perTest" | "perSuite";

/**
 * Everything needed to resolve one named setting via {@link Utils.getSetting}'s own
 * env-var → npm-config → test-runner-parameter → default precedence, plus a `cast` to
 * turn the raw resolved value (always a plain string from an env var/npm config, never
 * already the real type) into `TValue`.
 */
export interface SettingSources<TValue> {
  processEnvName?: string;
  npmPackageConfigName?: string;
  testRunnerParameterName?: string;
  defaultValue?: TValue;
  /** When `true`, resolving to nothing configured is logged calmly instead of as an error. */
  notFoundIsExpected?: boolean;
  /**
   * Parses/validates the raw resolved value into `TValue`. Receives `source` too — the
   * human-readable "where this came from" string {@link Utils.getSetting} already
   * produces — so a thrown validation error can name it.
   * @throws Whatever this function itself throws, propagated unchanged by {@link Settings.get}.
   */
  cast?: (raw: unknown, source: string) => TValue;
}

/**
 * One setting registered under two different, incompatible {@link SettingSources} —
 * thrown by {@link Settings.get}'s full form when the same `settingName` is registered
 * twice with sources that don't match. Carries `scope` so a test-runner driver can decide
 * what "the same setting means two different things" should do to the run: `'perSuite'`
 * is a suite-wide configuration mistake (the driver may choose to abort the whole run by
 * letting this propagate from a suite-level hook); `'perTest'` only needs to fail the one
 * test that triggered it. `Settings` itself never aborts anything — it only throws.
 */
export class SettingsConflictError extends Error {
  public readonly settingName: string;
  public readonly scope: SettingsScope;

  constructor(settingName: string, scope: SettingsScope) {
    super(`Settings: [${settingName}] is already registered with different sources (scope '${scope}') — register it once, with one consistent definition.`);
    this.name = "SettingsConflictError";
    this.settingName = settingName;
    this.scope = scope;
  }
}

/** One name's stored recipe — what {@link Settings.get}'s full form caches. */
interface SettingRegistration {
  /** Original casing of the registered name, for logs/errors — lookups themselves are case-insensitive. */
  displayName: string;
  logLevel: LogLevel;
  sources: SettingSources<unknown>;
  scope: SettingsScope;
}

/**
 * `Logger` can never import `Settings` (CLAUDE.md's isolation rule — importing it back
 * would let a log call trigger a setting resolution that itself logs, risking a cycle), so
 * it can't pull a fresh value from `Settings` the way `Detokeniser.delimiter`'s getter
 * does. These five settings are `Logger`'s own configuration, so `Settings` pushes into
 * `Logger` itself instead, every time one of these names resolves — full-form, name-only,
 * or an active override — so a driver's `beforeTest()` push, a `testOverride`-based
 * Gherkin step, and a reset all just work without each one separately remembering to touch
 * `Logger`. Keyed lowercase, matching every other lookup in this class.
 */
const LOGGER_PUSH_TARGETS: Record<string, (value: unknown) => void> = {
  "log level": (value) => { Log.loggingLevel = value as string; },
  "log max lines per message": (value) => { Log.maxLines = value as number; },
  "log output to console": (value) => { Log.logToConsole = value as boolean; },
  "log panic mode": (value) => { Log.panicMode = value as boolean; },
  "log abort test if fails": (value) => { Log.throwErrorIfLogOutputFails = value as boolean; },
};

/**
 * Resolves named settings (env var → npm config → test-runner-parameter → default),
 * remembers each one's recipe so later call sites can resolve it by name alone, and
 * tracks the one object (a Cucumber World, or any future test runner's equivalent) that
 * `testRunnerParameterName` lookups search within for the current test/suite.
 *
 * Three independent pieces of state, each cleared by a different call for a different
 * reason — never conflate them:
 * - **Registrations** (`_registrations`) — one {@link SettingSources} recipe per name,
 *   supplied once via {@link get}'s full form, resolved by name alone afterwards. Cleared
 *   selectively by {@link testClear} (`'perTest'` entries only — see its own doc comment).
 * - **Overrides** (`_overrides`) — a test forcing a name to one fixed value via
 *   {@link testOverride}, skipping resolution entirely. Cleared by {@link testClear}
 *   (every scope) or singly by {@link clearTestOverride}.
 * - **Test-runner parameters** (`_testRunnerParameters`) — the current World/profile
 *   object, bound by {@link setTestRunnerParameters}, cleared by
 *   {@link clearTestRunnerParameters}. Deliberately independent of {@link testClear} — a
 *   test runner that binds this once per *suite*, not per test, must not have it wiped by
 *   a per-test `testClear()` call.
 *
 * Also pushes into `Logger` directly for the five settings `Logger` itself owns (`'Log
 * Level'`, `'Log Max Lines per message'`, `'Log output to console'`, `'Log panic mode'`,
 * `'Log abort test if fails'` — see {@link LOGGER_PUSH_TARGETS}), since `Logger` can never
 * import `Settings` back to pull a value itself.
 *
 * Never caches a resolved *value* — only the recipe used to produce one. Every {@link get}
 * call re-resolves from scratch via {@link Utils.getSetting}, so an env var a test sets
 * mid-run (already the highest-precedence source) takes effect immediately, and a getter
 * that calls {@link get} on every read (e.g. `Detokeniser.delimiter`) is always current.
 *
 * @example
 * // Once, at module load or suite start — registers the recipe:
 * Settings.get<string>(LogLevels.TestInformation, "apiUrl", {
 *   processEnvName: "API_URL",
 *   testRunnerParameterName: "$.eaTest.apiUrl",
 *   defaultValue: "http://localhost:3000",
 * }, "perSuite");
 *
 * // Anywhere else, any number of times — resolves it fresh by name alone:
 * const { value } = Settings.get<string>("apiUrl");
 *
 * // A test-runner driver, once per test:
 * Settings.setTestRunnerParameters({ sourceName: "World", parameters: this.parameters });
 * // ...later, in the matching per-test teardown:
 * Settings.clearTestRunnerParameters();
 * Settings.testClear();
 */
export class Settings {
  private static _testRunnerParameters: TestRunnerParameters | undefined = undefined;
  private static readonly _registrations = new Map<string, SettingRegistration>();
  private static readonly _overrides = new Map<string, unknown>();

  /**
   * Binds the object `testRunnerParameterName` lookups search within for every
   * {@link get} call until the next {@link setTestRunnerParameters} or
   * {@link clearTestRunnerParameters}.
   *
   * @param testRunnerParameters - e.g. `{ sourceName: "World", parameters: this.parameters }`
   *   from a Cucumber `Before` hook. Pass `undefined` to clear it (equivalent to
   *   {@link clearTestRunnerParameters}).
   */
  public static setTestRunnerParameters(testRunnerParameters?: TestRunnerParameters): void {
    Settings._testRunnerParameters = testRunnerParameters;
  }

  /**
   * Clears the current test-runner parameters — equivalent to
   * `setTestRunnerParameters(undefined)`. Subsequent {@link get} calls with a
   * `testRunnerParameterName` find nothing to resolve it against, falling back to
   * `defaultValue`/`undefined`, same as {@link Utils.getSetting} always does with no
   * parameters object available.
   */
  public static clearTestRunnerParameters(): void {
    Settings._testRunnerParameters = undefined;
  }

  /**
   * Registers `settingName`'s recipe and resolves it, in one call. Every later call for
   * the same name (case-insensitive) — whether this full form again, or the name-only
   * form below — resolves through this same recipe.
   *
   * Calling this again for an already-registered name is only ever a genuine
   * re-registration if `sources` actually differs from what's cached: identical `sources`
   * is a silent no-op (the original `logLevel`/`scope` stay in effect), different
   * `sources` throws {@link SettingsConflictError} — two call sites disagreeing about what
   * one setting means is a configuration mistake, never something to pick a winner for.
   *
   * @param scope - `'perTest'` for a recipe that must be re-supplied every test (deleted
   *   by {@link testClear}); `'perSuite'` for one supplied once and never re-supplied.
   * @throws {SettingsConflictError} If `settingName` is already registered with different
   *   `sources`.
   * @throws Whatever `sources.cast` itself throws, if given.
   */
  public static get<TValue>(logLevel: LogLevel, settingName: string, sources: SettingSources<TValue>, scope: SettingsScope): SettingResult<TValue>;
  /**
   * Resolves `settingName`'s already-registered recipe, fresh, every call. `overrides`
   * (if given) merges on top of the cached recipe for this call only — the same
   * shallow-merge `{ ...cached, ...overrides }` the registered recipe itself is never
   * mutated by — handy for a call site with its own env-var/npm-config naming for an
   * otherwise shared setting, without re-registering the whole thing.
   *
   * @throws {Error} If `settingName` was never registered via the full form above.
   */
  public static get<TValue>(settingName: string, overrides?: Partial<SettingSources<TValue>>): SettingResult<TValue>;
  public static get<TValue>(
    logLevelOrSettingName: LogLevel | string,
    settingNameOrOverrides?: string | Partial<SettingSources<TValue>>,
    sources?: SettingSources<TValue>,
    scope?: SettingsScope,
  ): SettingResult<TValue> {
    // LogLevel is always a number (see Logger.Levels) and the name-only form's first
    // argument is always the setting name string, so this one check unambiguously tells
    // the two overloads apart.
    if (typeof logLevelOrSettingName === "number") {
      return Settings._getFullForm(logLevelOrSettingName, settingNameOrOverrides as string, sources as SettingSources<TValue>, scope as SettingsScope);
    }
    return Settings._getByName(logLevelOrSettingName, settingNameOrOverrides as Partial<SettingSources<TValue>> | undefined);
  }

  /**
   * Full-form implementation — see {@link get}'s own two overload doc comments for the
   * public contract. Split out from the name-only form below so each stays short enough
   * to read in one pass, rather than one function branching on which overload was called.
   */
  private static _getFullForm<TValue>(logLevel: LogLevel, settingName: string, sources: SettingSources<TValue>, scope: SettingsScope): SettingResult<TValue> {
    Utils.assertType(logLevel, "number", "Settings.get", "logLevel");
    Utils.assertShape(settingName, "nonEmptyString", "Settings.get", "settingName");
    Utils.assertShape(sources, "nonNullObject", "Settings.get", "sources");
    if (scope !== "perTest" && scope !== "perSuite") {
      Log.logErrorAndThrow(`Cannot Settings.get as [scope] not 'perTest' or 'perSuite'. Is [${Utils.describeValue(scope)}]`);
    }
    const key = settingName.toLowerCase();

    // An active override always wins, unconditionally, before registration/conflict logic
    // even runs — forcing a value is the whole point of testOverride(), so a registered
    // recipe (new or pre-existing) underneath it is irrelevant while the override stands.
    const overrideResult = Settings._resolveOverrideIfActive<TValue>(key, sources.cast);
    if (overrideResult) {
      return overrideResult;
    }

    const existing = Settings._registrations.get(key);
    if (Utils.isUndefined(existing)) {
      // First time this name has been seen — store its recipe so every later call (this
      // one included, via the lookup just below) resolves through one single definition.
      Settings._registrations.set(key, { displayName: settingName, logLevel, sources: sources as SettingSources<unknown>, scope });
    } else if (!Settings._sourcesAreEqual(existing.sources, sources as SettingSources<unknown>)) {
      // Same name, different sources — two call sites disagree about what this setting
      // even means. Log and throw rather than silently keeping whichever registered first.
      const conflict = new SettingsConflictError(existing.displayName, existing.scope);
      Log.writeLine(LogLevels.Error, conflict.message);
      throw conflict;
    }
    // Else: identical sources re-supplied — the cached registration (and its originally-
    // declared logLevel/scope) stays exactly as it was; this call changes nothing.

    // Resolve through the stored registration, not the raw parameters this call happened
    // to pass — identical either way when sources matched, but this is the one path for
    // both the first-ever call and every repeat, so there's only one resolution behavior
    // to reason about, not two.
    const registration = Settings._registrations.get(key) as SettingRegistration;
    return Settings._resolveAndCast<TValue>(registration.logLevel, registration.displayName, registration.sources as SettingSources<TValue>);
  }

  /**
   * Name-only implementation — see {@link get}'s own two overload doc comments for the
   * public contract.
   */
  private static _getByName<TValue>(settingName: string, overrides?: Partial<SettingSources<TValue>>): SettingResult<TValue> {
    Utils.assertShape(settingName, "nonEmptyString", "Settings.get", "settingName");
    if (!Utils.isUndefined(overrides)) {
      Utils.assertShape(overrides, "nonNullObject", "Settings.get", "overrides");
    }
    const key = settingName.toLowerCase();

    // Same override short-circuit as the full form — an override skips resolution (and
    // the per-call overrides merge below) entirely. Cast with whatever the registration
    // (if any) already declares — a name overridden before it's ever been registered has
    // no cast to apply, same as today.
    const overrideResult = Settings._resolveOverrideIfActive<TValue>(key, Settings._registrations.get(key)?.sources.cast as ((raw: unknown, source: string) => TValue) | undefined);
    if (overrideResult) {
      return overrideResult;
    }

    const registration = Settings._registrations.get(key);
    if (Utils.isUndefined(registration)) {
      Log.logErrorAndThrow(`Settings.get: no setting registered under name [${settingName}] — call the full form (logLevel, settingName, sources, scope) first.`);
    }
    // Merge this call's overrides on top of the registered recipe, local to this one
    // call — never written back, so every other caller still sees the original recipe.
    const merged: SettingSources<TValue> = { ...(registration.sources as SettingSources<TValue>), ...overrides };
    return Settings._resolveAndCast<TValue>(registration.logLevel, registration.displayName, merged);
  }

  /**
   * Returns `undefined` if `key` has no active override. Otherwise casts the override via
   * `cast` (if given) — the same cast its own registration would otherwise apply, so an
   * overridden value reaches a caller in the same real type a resolved one would (a
   * Gherkin-authored override is always a raw string; `Logger.panicMode`'s own setter
   * requires an actual `boolean`, for instance) — pushes it to {@link LOGGER_PUSH_TARGETS}
   * (same as {@link _resolveAndCast} does for the non-override path), and returns it.
   */
  private static _resolveOverrideIfActive<TValue>(key: string, cast?: (raw: unknown, source: string) => TValue): SettingResult<TValue> | undefined {
    if (!Settings._overrides.has(key)) {
      return undefined;
    }
    const raw = Settings._overrides.get(key);
    const value = (cast ? cast(raw, "Test override") : raw) as TValue;
    LOGGER_PUSH_TARGETS[key]?.(value);
    return { value, source: "Test override" };
  }

  /**
   * Resolves `sources` via {@link Utils.getSetting}, against whatever
   * {@link setTestRunnerParameters} last bound, then applies `sources.cast` if given.
   * Never caches the result — called fresh by both {@link _getFullForm} and
   * {@link _getByName}, every time either runs. Also pushes the final, cast value to
   * {@link LOGGER_PUSH_TARGETS}, if `settingName` is one of the handful `Logger` owns.
   */
  private static _resolveAndCast<TValue>(logLevel: LogLevel, settingName: string, sources: SettingSources<TValue>): SettingResult<TValue> {
    const result = Utils.getSetting<TValue>(logLevel, settingName, sources, Settings._testRunnerParameters);
    const finalResult = sources.cast ? { value: sources.cast(result.value, result.source), source: result.source } : result;
    LOGGER_PUSH_TARGETS[settingName.toLowerCase()]?.(finalResult.value);
    return finalResult;
  }

  /**
   * Whether two {@link SettingSources} describe the same recipe — the comparison
   * {@link _getFullForm} uses to decide "identical re-registration" from "genuine
   * conflict." `cast` is compared by reference only: two functions can never be judged
   * structurally identical, and the common case (a fresh closure passed on every call)
   * would otherwise never match itself. `defaultValue` is compared via
   * {@link Utils.safeStringify} rather than `===`, so an object/array default (not just a
   * primitive) still compares by content, not by object identity.
   */
  private static _sourcesAreEqual(a: SettingSources<unknown>, b: SettingSources<unknown>): boolean {
    return (
      a.processEnvName === b.processEnvName &&
      a.npmPackageConfigName === b.npmPackageConfigName &&
      a.testRunnerParameterName === b.testRunnerParameterName &&
      a.notFoundIsExpected === b.notFoundIsExpected &&
      a.cast === b.cast &&
      Utils.safeStringify(a.defaultValue) === Utils.safeStringify(b.defaultValue)
    );
  }

  /**
   * Forces `settingName` (case-insensitive) to resolve to `value` unconditionally —
   * every {@link get} call for it, by either form, returns `value` immediately, skipping
   * resolution and the registration-conflict check both. Does not require `settingName`
   * to already be registered.
   */
  public static testOverride<TValue>(settingName: string, value: TValue): void {
    Utils.assertShape(settingName, "nonEmptyString", "Settings.testOverride", "settingName");
    Settings._overrides.set(settingName.toLowerCase(), value);
  }

  /**
   * Removes `settingName`'s override, if any — a no-op if it has none. The next
   * {@link get} call for it falls through to its real registered recipe again. Scoped to
   * one name, unlike {@link testClear}'s blanket override reset, so e.g.
   * `Detokeniser.reset()` can undo its own override without touching any other setting's.
   */
  public static clearTestOverride(settingName: string): void {
    Utils.assertShape(settingName, "nonEmptyString", "Settings.clearTestOverride", "settingName");
    Settings._overrides.delete(settingName.toLowerCase());
  }

  /**
   * Clears every per-test setting registration and override, called once per test — see
   * `@controlium/framework`'s `LifecycleHooks.afterTest()`, which calls this alongside
   * {@link clearTestRunnerParameters} as part of its own "clear every per-test ambient
   * static" sweep.
   *
   * - `'perTest'`-scoped registrations are deleted entirely, not just their override — the
   *   next test's own full-form {@link get} call must re-supply `sources` from scratch,
   *   exactly as if this name had never been seen before.
   * - `'perSuite'`-scoped registrations are left in place — only an active override on
   *   one is removed, falling back to its real recipe again. The registration itself
   *   survives, by design: a `'perSuite'` recipe is meant to be supplied once and never
   *   re-supplied, so deleting it here would leave the very next {@link get}-by-name call
   *   with nothing to resolve.
   *
   * Deliberately independent of {@link clearTestRunnerParameters} — a test runner that
   * binds test-runner parameters once per *suite*, not per test, must not have that
   * binding wiped by this per-test call.
   */
  public static testClear(): void {
    // Snapshot the entries before mutating — deleting from _registrations mid-iteration
    // is well-defined in JS, but copying first keeps the intent ("decide per entry, then
    // act") obvious without relying on that guarantee.
    for (const [key, registration] of [...Settings._registrations]) {
      // Every scope's active override is test-local state layered on top of its recipe —
      // always cleared here, regardless of scope.
      Settings._overrides.delete(key);
      if (registration.scope === "perTest") {
        // The recipe itself is scoped to one test too — delete it so the next test
        // re-registers from scratch rather than silently reusing a stale definition.
        Settings._registrations.delete(key);
      }
    }
  }
}
