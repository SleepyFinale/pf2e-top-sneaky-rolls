# PF2e Top Sneaky Rolls

A Foundry VTT module for the Pathfinder 2e system.

When a player has Foundry set to **manual/physical dice** and makes a **secret check** (Seek, Recall Knowledge, Sense Motive, an inline check with the `secret` trait, and so on), they are no longer asked to enter a roll. The module rolls the check digitally, and it is posted the way PF2e normally posts secret checks: a **blind roll from the player that only the GM can see**.

Normal checks are unchanged. Players are still prompted for physical dice on everything else.

## Install

In Foundry, go to **Add-on Modules → Install Module** and paste this manifest URL:

```text
https://github.com/SleepyFinale/pf2e-top-sneaky-rolls/releases/latest/download/module.json
```

Then enable **PF2e Top Sneaky Rolls** in your world under **Manage Modules**. [libWrapper](https://foundryvtt.com/packages/lib-wrapper) is recommended but not required.

## Settings

| Setting | Scope | Default | What it does |
| --- | --- | --- | --- |
| Auto-roll secret checks | World | On | Main on/off switch. |
| Also apply to GMs | World | Off | GMs are skipped by default. Turn this on if a GM also uses manual dice. |
| Debug logging | Client | Off | Logs to the browser console (F12) whenever a roll is forced digital or a manual dice prompt opens. The log includes a stack trace showing what opened the prompt. |

If PF2e's metagame setting **"Show results of secret checks"** is on, secret checks are not secret, and this module leaves them alone.

## Why this happens

### Older macros (e.g. PF2e Workbench's Recall Knowledge)

PF2e Workbench's Recall Knowledge macro (and other macros written before Foundry v14) calls `skill.roll({ rollMode: "blindroll", createMessage: false })` for every Recall Knowledge skill, just to read the modifiers. It then rolls its own d20 and ignores those rolls. Foundry v14 renamed `rollMode` to `messageMode`, and PF2e 8.x only reads the new name. So the macro's "blind" request is silently dropped, PF2e treats the hidden rolls as public, and players on manual dice get prompted for rolls that are thrown away.

This module translates the old `rollMode` values (`blindroll`, `gmroll`, `selfroll`, `publicroll`) to the new `messageMode` names before PF2e sees them. Those rolls are blind again, so no prompt appears.

### Everything else

PF2e already tells Foundry not to prompt on blind secret checks: `Check.roll` evaluates the roll with `allowInteractive: false`. If players still see the prompt, it is coming from somewhere else:

- a change in how Foundry core v14 handles manual dice fulfillment, or
- another dice module that prompts without checking the `allowInteractive` flag (for example, some "physical dice" or "manual rolls" modules).

This module blocks the prompt at three levels:

1. **PF2e:** it wraps `game.pf2e.Check.roll` and `rerollFromMessage` to note which checks are secret.
2. **Roll:** it wraps `Roll#evaluate` / `Roll#_evaluate` to force `allowInteractive: false` for those rolls.
3. **Prompt:** it wraps `RollResolver#awaitFulfillment` / `addTerm` / `resolveResult`. If the manual-entry window opens anyway for one of those rolls, it is never shown and the dice fall back to digital.

If you still get a prompt with this module enabled, turn on **Debug logging** and check the console. The stack trace shows which code opened the prompt, which is usually another dice module.

## Compatibility

- Foundry VTT v13–v14 (verified 14.371)
- Pathfinder 2e system 7.x–8.x (verified 8.7.2)
