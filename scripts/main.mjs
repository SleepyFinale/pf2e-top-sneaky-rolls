/**
 * PF2e Top Sneaky Rolls
 *
 * When a player uses manual or physical dice and makes a PF2e secret check (Seek,
 * Recall Knowledge, Sense Motive, an inline check with the "secret" trait, etc.),
 * this module skips the manual dice entry prompt. The check is rolled digitally
 * and posted the way PF2e already does it: a blind roll from the player that only
 * the GM can see.
 *
 * It works at three levels, so it still helps if one level changes in a future update:
 *   A. PF2e:   wraps game.pf2e.Check.roll / rerollFromMessage to note which checks are secret, and
 *              ties each one to the specific CheckRoll it produces (matched by type/identifier).
 *   B. Roll:   wraps Roll#evaluate and Roll#_evaluate to pass { allowInteractive: false }
 *              for those rolls. With that option, core Foundry rolls digitally and does not prompt.
 *   C. Prompt: wraps RollResolver#awaitFulfillment, addTerm and resolveResult. If the manual
 *              entry window would open for a roll that should be digital anyway, it is
 *              never shown and the dice fall back to digital results.
 */

const ID = "pf2e-top-sneaky-rolls";
const LOG = `${ID} |`;

/** Roll instances that must be resolved digitally, with no manual entry prompt. */
const FORCED = new WeakSet();

/**
 * PF2e check contexts that are being rolled right now and started out secret.
 * PF2e mutates the context in place (including from the check dialog), so the
 * final message mode is read when the roll is evaluated, not when the check starts.
 * @type {Array<{context: object, isReroll: boolean, used: boolean}>}
 */
const pendingSecret = [];

/** The PF2e CheckRoll class, once the system has set up. */
let CheckRollCls = null;

/* -------------------------------------------- */
/*  Settings helpers                            */
/* -------------------------------------------- */

function setting(key) {
  try {
    return game.settings.get(ID, key);
  } catch {
    return undefined;
  }
}

function debug(...args) {
  if (setting("debug")) console.log(LOG, ...args);
}

/** Whether the module should do anything for the current user. */
function isActive() {
  if (!game.user) return false;
  if (setting("enabled") === false) return false;
  return !game.user.isGM || !!setting("includeGM");
}

/** True if PF2e is set to show secret checks to everyone, so they are not secret. */
function secretChecksRevealed() {
  return !!game.pf2e?.settings?.metagame?.secretChecks;
}

/** Message modes that mean "the roller can't see the result". */
const BLIND_MODES = new Set(["blind", "blindroll"]);
/** "GM only" modes: a GM's own secret checks use these. */
const GM_MODES = new Set(["gm", "gmroll"]);

function isBlindMode(mode) {
  return typeof mode === "string" && BLIND_MODES.has(mode);
}

/** Whether a final message mode means this user's roll should be hidden (so not prompted). */
function isHiddenModeForUser(mode) {
  if (isBlindMode(mode)) return true;
  return typeof mode === "string" && GM_MODES.has(mode) && !!game.user?.isGM;
}

/**
 * Find the pending secret check that produced this CheckRoll, if any, and mark it used.
 * Matching on type/identifier/reroll keeps unrelated checks made at the same time
 * (e.g. while a secret check's dialog is still open) from being forced.
 */
function claimPendingSecret(roll) {
  if (!pendingSecret.length || !CheckRollCls || !(roll instanceof CheckRollCls)) return null;
  const ro = roll.options ?? {};
  if (ro.rollerId && ro.rollerId !== game.userId) return null;
  for (let i = pendingSecret.length - 1; i >= 0; i--) {
    const entry = pendingSecret[i];
    if (entry.used) continue;
    const ctx = entry.context ?? {};
    if ((ctx.type ?? null) !== (ro.type ?? null)) continue;
    if ((ctx.identifier ?? null) !== (ro.identifier ?? null)) continue;
    if (!!entry.isReroll !== !!ro.isReroll) continue;
    entry.used = true;
    return entry;
  }
  return null;
}

function hasSecretOption(options) {
  if (!options) return false;
  if (options instanceof Set) return options.has("secret");
  if (Array.isArray(options)) return options.includes("secret");
  return false;
}

/* -------------------------------------------- */
/*  Deciding whether a roll should be forced    */
/* -------------------------------------------- */

/**
 * @param {Roll} roll
 * @param {object} [options]   Options passed to evaluate / _evaluate.
 * @returns {boolean}
 */
function shouldForce(roll, options = {}) {
  if (!roll || !isActive()) return false;
  if (FORCED.has(roll)) return true;

  // Minimized or maximized rolls never prompt in core, so leave them alone.
  if (options.minimize === true || options.maximize === true) return false;

  // The caller (e.g. PF2e for blind checks) already asked for a digital roll.
  // Remember this so a prompt opened later anyway (Fallback C) is also blocked.
  if (options.allowInteractive === false) return true;

  // Fallback: the CheckRoll of a secret PF2e check whose final mode is still hidden.
  // (If the player switched it to a visible mode in the dialog, leave it alone.)
  const entry = claimPendingSecret(roll);
  if (entry && isHiddenModeForUser(entry.context?.messageMode ?? entry.context?.rollMode)) return true;

  // System-agnostic: a roll that says it is blind.
  const mode = options.messageMode ?? options.rollMode ?? roll.options?.messageMode ?? roll.options?.rollMode;
  if (isBlindMode(mode)) return true;

  return false;
}

/* -------------------------------------------- */
/*  Patching utility (libWrapper optional)      */
/* -------------------------------------------- */

/**
 * Wrap a method. Uses libWrapper when it is active, or a plain wrapper otherwise.
 * @param {string} path         Dotted path from globalThis, e.g. "foundry.dice.Roll.prototype.evaluate".
 * @param {Function} fn         function(wrapped, ...args), called with the original `this`.
 * @param {"WRAPPER"|"MIXED"} [type]  libWrapper type. Use "MIXED" when fn may skip calling `wrapped`.
 */
function wrap(path, fn, type = "WRAPPER") {
  if (globalThis.libWrapper) {
    try {
      globalThis.libWrapper.register(ID, path, fn, type);
      return true;
    } catch (err) {
      console.warn(LOG, `libWrapper could not wrap ${path}; trying direct patch.`, err);
    }
  }
  const parts = path.split(".");
  const key = parts.pop();
  const owner = parts.reduce((o, k) => o?.[k], globalThis);
  const original = owner?.[key];
  if (typeof original !== "function") {
    console.warn(LOG, `Cannot wrap ${path}: not found.`);
    return false;
  }
  owner[key] = function (...args) {
    return fn.call(this, original.bind(this), ...args);
  };
  return true;
}

/* -------------------------------------------- */
/*  Level B: Roll evaluation                    */
/* -------------------------------------------- */

function forceOptions(roll, options) {
  options ??= {};
  if (roll._root) return options; // Only top-level rolls own a resolver.
  if (!shouldForce(roll, options)) return options;
  if (!FORCED.has(roll)) {
    FORCED.add(roll);
    debug("Forcing digital evaluation for", roll.formula, roll);
  }
  return { ...options, allowInteractive: false };
}

function patchRoll() {
  wrap("foundry.dice.Roll.prototype.evaluate", function (wrapped, options = {}) {
    return wrapped(forceOptions(this, options));
  });
  wrap("foundry.dice.Roll.prototype._evaluate", function (wrapped, options = {}) {
    return wrapped(forceOptions(this, options));
  });
}

/* -------------------------------------------- */
/*  Level C: RollResolver prompt                */
/* -------------------------------------------- */

function patchResolver() {
  const Resolver = foundry.applications?.dice?.RollResolver;
  if (!Resolver) {
    console.warn(LOG, "RollResolver class not found; skipping prompt-level guard.");
    return;
  }
  const base = "foundry.applications.dice.RollResolver.prototype";

  wrap(`${base}.awaitFulfillment`, function (wrapped, ...args) {
    const roll = this.roll;
    if (setting("debug")) console.trace(LOG, "RollResolver opening for", roll?.formula, roll);
    if (roll && (FORCED.has(roll) || shouldForce(roll))) {
      FORCED.add(roll);
      // Detach the resolver so the dice fall back to digital results.
      if (roll._resolver === this) roll._resolver = undefined;
      debug("Suppressed manual dice prompt for", roll.formula);
      return Promise.resolve();
    }
    return wrapped(...args);
  }, "MIXED");

  wrap(`${base}.addTerm`, function (wrapped, term, ...args) {
    if (this.roll && FORCED.has(this.roll)) return Promise.resolve();
    return wrapped(term, ...args);
  }, "MIXED");

  // An undefined result makes the DiceTerm use a random digital face.
  wrap(`${base}.resolveResult`, function (wrapped, ...args) {
    if (this.roll && FORCED.has(this.roll)) return Promise.resolve(undefined);
    return wrapped(...args);
  }, "MIXED");
}

/* -------------------------------------------- */
/*  Level A: PF2e checks                        */
/* -------------------------------------------- */

function patchPF2e() {
  const Check = game.pf2e?.Check;
  if (!Check?.roll) {
    console.warn(LOG, "game.pf2e.Check not found; PF2e-specific detection disabled.");
    return;
  }
  CheckRollCls =
    CONFIG.Dice.rolls?.find?.((r) => r?.name === "CheckRoll") ?? game.pf2e?.CheckRoll ?? null;

  wrap("game.pf2e.Check.roll", async function (wrapped, check, context, ...rest) {
    // Keep one context object: PF2e mutates the one it receives, so we can read the final mode later.
    context ??= {};
    const secret =
      isActive() && !context.isReroll && hasSecretOption(context.options) && !secretChecksRevealed();
    if (!secret) return wrapped(check, context, ...rest);

    debug("Secret check detected", context.options);
    const entry = { context, isReroll: false, used: false };
    pendingSecret.push(entry);
    try {
      return await wrapped(check, context, ...rest);
    } finally {
      pendingSecret.splice(pendingSecret.indexOf(entry), 1);
    }
  });

  if (Check.rerollFromMessage) {
    wrap("game.pf2e.Check.rerollFromMessage", async function (wrapped, message, ...rest) {
      // Decide from the mode the message was actually posted in, as PF2e does for rerolls.
      const ctx = message?.flags?.pf2e?.context;
      const mode = message?.blind === true ? "blind" : (ctx?.messageMode ?? ctx?.rollMode);
      if (!isActive() || !isHiddenModeForUser(mode)) return wrapped(message, ...rest);

      debug("Rerolling a secret check", message);
      const entry = { context: { ...ctx, messageMode: mode }, isReroll: true, used: false };
      pendingSecret.push(entry);
      try {
        return await wrapped(message, ...rest);
      } finally {
        pendingSecret.splice(pendingSecret.indexOf(entry), 1);
      }
    });
  }
}

/* -------------------------------------------- */
/*  Legacy macros: rollMode -> messageMode      */
/* -------------------------------------------- */

/**
 * Foundry v13-era roll modes and their v14 message-mode names.
 * Older macros (e.g. PF2e Workbench's Recall Knowledge macro) call
 * `statistic.roll({ rollMode: "blindroll", ... })`. PF2e 8.x on Foundry v14 only
 * reads `messageMode`, so the blind request is silently dropped, the check is
 * treated as public, and players on manual dice get prompted.
 */
const LEGACY_ROLL_MODES = { publicroll: "public", gmroll: "gm", blindroll: "blind", selfroll: "self" };

function mapLegacyRollMode(rollMode) {
  if (typeof rollMode !== "string") return null;
  const modes = CONFIG.ChatMessage?.modes;
  const mapped = LEGACY_ROLL_MODES[rollMode] ?? rollMode;
  if (modes && !(mapped in modes)) return null;
  return mapped;
}

let statisticPatched = false;

/**
 * PF2e does not expose StatisticCheck, so find its prototype through any loaded
 * actor's statistic (skills, perception, saves) and patch its roll method there.
 */
function patchStatisticCheck(actors) {
  if (statisticPatched) return true;
  for (const actor of actors ?? []) {
    const stat = Object.values(actor?.skills ?? {})[0] ?? actor?.perception ?? actor?.saves?.fortitude;
    const check = stat?.check;
    if (!check || typeof check.roll !== "function") continue;

    let proto = Object.getPrototypeOf(check);
    while (proto && !Object.prototype.hasOwnProperty.call(proto, "roll")) proto = Object.getPrototypeOf(proto);
    if (!proto) continue;

    const original = proto.roll;
    proto.roll = function (args = {}, ...rest) {
      if (
        isActive() && args && typeof args === "object" &&
        args.messageMode === undefined && typeof args.rollMode === "string"
      ) {
        const messageMode = mapLegacyRollMode(args.rollMode);
        if (messageMode) {
          debug(`Mapped legacy rollMode "${args.rollMode}" to messageMode "${messageMode}"`, args);
          args = { ...args, messageMode };
        }
      }
      return original.call(this, args, ...rest);
    };
    statisticPatched = true;
    debug("Patched StatisticCheck#roll for legacy rollMode support");
    return true;
  }
  return false;
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

Hooks.once("init", () => {
  game.settings.register(ID, "enabled", {
    name: "PF2ETSR.Settings.Enabled.Name",
    hint: "PF2ETSR.Settings.Enabled.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
  });
  game.settings.register(ID, "includeGM", {
    name: "PF2ETSR.Settings.IncludeGM.Name",
    hint: "PF2ETSR.Settings.IncludeGM.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });
  game.settings.register(ID, "debug", {
    name: "PF2ETSR.Settings.Debug.Name",
    hint: "PF2ETSR.Settings.Debug.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
  });

  patchRoll();
  patchResolver();
});

Hooks.once("setup", () => {
  if (game.system.id !== "pf2e") {
    console.log(LOG, `System is "${game.system.id}", not pf2e; only the generic blind-roll guard is active.`);
    return;
  }
  patchPF2e();
});

Hooks.once("ready", () => {
  if (game.system.id === "pf2e" && !patchStatisticCheck(game.actors)) {
    // No actor with statistics yet (e.g. an empty world): try again when one shows up.
    const retry = (actor) => {
      if (patchStatisticCheck([actor])) {
        Hooks.off("createActor", retry);
        Hooks.off("updateActor", retry);
      }
    };
    Hooks.on("createActor", retry);
    Hooks.on("updateActor", retry);
  }
  console.log(LOG, "Ready.", {
    libWrapper: !!globalThis.libWrapper,
    active: isActive(),
    legacyRollModeSupport: statisticPatched,
  });
});
