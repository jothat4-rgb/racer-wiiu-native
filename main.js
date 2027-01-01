import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

import {
  world,
  system,
  EntityDamageCause,
  EquipmentSlot,
  CommandPermissionLevel,
  CustomCommandParamType,
  CustomCommandStatus,
} from "@minecraft/server";

const ALLY_TAG = "stick_ally";
const OWNER_PROP = "stick_ally:owner";
const CREAKING_OWNER_GAZE_MIGRATION_TAG = "stick_ally:creaking_owner_gaze_v231";
const ARMOR_DIRECTOR_TAG = "stick_ally:armor_directing";
const WITCH_HEALING_TAG = "stick_ally:witch_healing";
const WITCH_FOLLOW_PROP = "stick_ally:witch_follow_distance";
const WITCH_HEAL_COOLDOWN_PROP = "stick_ally:witch_heal_cooldown";
const ARMOR_DIRECTOR_TIMEOUT = 900; // 45 seconds at 20 ticks per second
const ARMOR_DIRECTOR_MOBS = new Set([
  "minecraft:zombie_villager_v2", "minecraft:parched", "minecraft:bogged",
  "minecraft:zombie_pigman", "minecraft:stray", "minecraft:drowned",
  "minecraft:husk", "minecraft:frostbite", "minecraft:pillager",
  "minecraft:vindicator", "minecraft:piglin", "minecraft:skeleton",
  "minecraft:zombie", "minecraft:evocation_illager", "minecraft:wither_skeleton",
]);

const EXCLUDED_MOBS = new Set([
  "minecraft:ender_dragon",
  "minecraft:wither",
]);

// Only the original v1 entity types listed here can be recruited in v2.
// Slime and the unused regular Zombie Villager are intentionally excluded.
const RECRUITMENT_COSTS = new Map([
  ["minecraft:silverfish", ["Silverfish", 6]],
  ["minecraft:endermite", ["Endermite", 7]],
  ["minecraft:zombie", ["Zombie", 10]],
  ["minecraft:spider", ["Spider", 12]],
  ["minecraft:husk", ["Husk", 12]],
  ["minecraft:zombie_villager_v2", ["Zombie Villager V2", 14]],
  ["minecraft:drowned", ["Drowned", 17]],
  ["minecraft:creeper", ["Creeper", 18]],
  ["minecraft:zombie_pigman", ["Zombie Pigman", 18]],
  ["minecraft:skeleton", ["Skeleton", 20]],
  ["minecraft:cave_spider", ["Cave Spider", 22]],
  ["minecraft:stray", ["Stray", 22]],
  ["minecraft:bogged", ["Bogged", 22]],
  ["minecraft:pillager", ["Pillager", 22]],
  ["minecraft:piglin", ["Piglin", 22]],
  ["minecraft:parched", ["Parched", 23]],
  ["minecraft:phantom", ["Phantom", 23]],
  ["minecraft:magma_cube", ["Magma Cube", 24]],
  ["minecraft:camel_husk", ["Camel Husk", 25]],
  ["minecraft:zombie_nautilus", ["Zombie Nautilus", 25]],
  ["minecraft:frostbite", ["Frostbite", 28]],
  ["minecraft:breeze", ["Breeze", 30]],
  ["minecraft:vindicator", ["Vindicator", 32]],
  ["minecraft:hoglin", ["Hoglin", 32]],
  ["minecraft:vex", ["Vex", 34]],
  ["minecraft:enderman", ["Enderman", 35]],
  ["minecraft:witch", ["Witch", 35]],
  ["minecraft:blaze", ["Blaze", 36]],
  ["minecraft:wither_skeleton", ["Wither Skeleton", 36]],
  ["minecraft:guardian", ["Guardian", 38]],
  ["minecraft:piglin_brute", ["Piglin Brute", 40]],
  ["minecraft:zoglin", ["Zoglin", 42]],
  ["minecraft:shulker", ["Shulker", 45]],
  ["minecraft:ghast", ["Ghast", 48]],
  ["minecraft:evocation_illager", ["Evocation Illager", 50]],
  ["minecraft:ravager", ["Ravager", 55]],
  ["minecraft:elder_guardian", ["Elder Guardian", 65]],
  ["minecraft:creaking", ["Creaking", 85]],
  ["minecraft:warden", ["Warden", 100]],
]);

const SPECIAL_ALLY_LIMITS = new Map([
  ["minecraft:creaking", 1],
  ["minecraft:warden", 1],
]);

const RANGED_MOBS = new Set([
  "minecraft:skeleton",
  "minecraft:stray",
  "minecraft:bogged",
  "minecraft:parched",
  "minecraft:witch",
  "minecraft:pillager",
  "minecraft:blaze",
  "minecraft:ghast",
  "minecraft:breeze",
  "minecraft:drowned",
  "minecraft:shulker",
]);

const EQUIP_SLOTS = [
  EquipmentSlot.Mainhand,
  EquipmentSlot.Offhand,
  EquipmentSlot.Head,
  EquipmentSlot.Chest,
  EquipmentSlot.Legs,
  EquipmentSlot.Feet,
  EquipmentSlot.Body,
];

const DEFENSE_RADIUS = 28;
const DEFENSE_DURATION_TICKS = 200;
const MELEE_RANGE = 2.8;
const RANGED_RANGE = 12;
const ALLY_ATTACK_DAMAGE = 4;
const ALLY_ATTACK_COOLDOWN = 20;

const playerThreats = new Map();
const allyCooldowns = new Map();
const ignoreRecruitIds = new Set();
const armorOrders = new Map();

let pvpEnabled = false;
let modeLoaded = false;

function loadMode() {
  try {
    world.getDimension("overworld").runCommand("function stick_ally_mode");
    const obj = world.scoreboard.getObjective("stick_ally_mode");
    const score = obj?.getScore("pvp") ?? 0;
    pvpEnabled = score === 1;
    modeLoaded = true;
  } catch {
    // Will retry on next tick/event if world isn't ready yet
  }
}

world.afterEvents.worldLoad.subscribe(() => {
  playerThreats.clear();
  loadMode();
  system.runTimeout(clearStaleArmorOrders, 20);
});
system.runTimeout(loadMode, 10);
system.runTimeout(clearStaleArmorOrders, 30);

function isRecruitableHostile(entity) {
  if (!entity || entity.typeId === "minecraft:player") return false;
  if (EXCLUDED_MOBS.has(entity.typeId)) return false;
  if (entity.typeId === "minecraft:hoglin") return true;
  try {
    const family = entity.getComponent("minecraft:type_family");
    return family ? family.hasTypeFamily("monster") : false;
  } catch {
    return false;
  }
}

function isEligibleRecruitmentMob(entity) {
  return Boolean(entity && RECRUITMENT_COSTS.has(entity.typeId));
}

function countOwnedType(player, typeId) {
  let count = 0;
  for (const dimensionId of ["overworld", "nether", "the_end"]) {
    try {
      const dimension = world.getDimension(dimensionId);
      const allies = dimension.getEntities({ tags: [ALLY_TAG] });
      for (const ally of allies) {
        if (ally.typeId === typeId && getOwnerId(ally) === player.id) count++;
      }
    } catch {}
  }
  return count;
}

function getRecruitmentCost(typeId) {
  return RECRUITMENT_COSTS.get(typeId)?.[1];
}

function sendAllyCostList(player) {
  const rows = [...RECRUITMENT_COSTS.values()]
    .map(([name, cost]) => `${name}: ${cost} levels`);
  player.sendMessage("§6[PVP stick alley v2.2] Recruitment prices:");
  for (let i = 0; i < rows.length; i += 8) {
    player.sendMessage("§e" + rows.slice(i, i + 8).join(" §7| §e"));
  }
  player.sendMessage("§7Slime and regular Zombie Villager are excluded.");
}

function sendAllyHelp(player) {
  player.sendMessage("§6[PVP stick alley v2.2] Commands:");
  player.sendMessage("§e/ally:help §7- Show these commands.");
  player.sendMessage("§e/ally:cost §7- Show all recruitment prices.");
  player.sendMessage("§e/ally:cost mob_name §7- Show one mob's price.");
  player.sendMessage("§e/ally:info §7- Explain ally features and limitations.");
  player.sendMessage("§e/ally:settings §7- Open the ally settings menu.");
  player.sendMessage("§e/ally:witchsettings §7- Open witch follow-distance and healing cooldown settings directly.");
  player.sendMessage("§7For mob names with spaces, use underscores (example: zombie_villager_v2).");
  player.sendMessage("§7Recruitment costs XP levels. Failed attempts cost nothing.");
  player.sendMessage("§7You cannot recruit another player's ally. Sneak + hit your own ally with a stick to release it.");
  player.sendMessage("§7You may own one Creaking and one Warden at a time; you can own both.");
  player.sendMessage("§7Slime is excluded because splitting can create new mobs without inherited ownership.");
  player.sendMessage("§7Use any shovel on your own equipment-capable ally to send it to the nearest heavy weighted iron pressure plate.");
}

function sendAllyInfo(player) {
  player.sendMessage("§6[PVP stick alley v2.2] Ally information:");
  player.sendMessage("§eSlimes §7are excluded because splitting can create new mobs without inherited ally ownership.");
  player.sendMessage("§eWitches §7can throw a healing splash potion when your health falls below 50%, and resume normal combat after your health rises above 80%.");
  player.sendMessage("§cWitch splash potions can still affect nearby allies or players. Healing potions can hurt undead allies caught in the splash.");
  player.sendMessage("§eAlly Armor Director: §7hit your own equipment-capable ally with any shovel. It seeks the nearest heavy weighted iron pressure plate within its search range.");
  player.sendMessage("§7If no reachable iron pressure plate is found, the movement order cancels after about 45 seconds.");
  player.sendMessage("§7Some allied mob types are prevented from intentionally targeting villagers and wandering traders; accidental damage is still possible.");
  player.sendMessage("§7Only mobs with natural equipment/pickup behavior respond to Ally Armor Director.");
}

function getWitchFollowDistance(player) {
  try {
    const stored = player.getDynamicProperty(WITCH_FOLLOW_PROP);
    if (typeof stored === "number" && Number.isFinite(stored)) {
      return Math.max(8, Math.min(10, Math.round(stored)));
    }
  } catch {}
  return 10;
}

function getWitchHealCooldown(player) {
  try {
    const stored = player.getDynamicProperty(WITCH_HEAL_COOLDOWN_PROP);
    if (typeof stored === "number" && Number.isFinite(stored)) {
      return Math.max(1, Math.min(10, Math.round(stored)));
    }
  } catch {}
  return 5;
}

function applyWitchFollowDistance(witch, distance) {
  try { witch.triggerEvent(`stick_ally:set_follow_${distance}`); } catch {}
}

function applyWitchSettingToOwnedWitches(player, distance, cooldown = getWitchHealCooldown(player)) {
  for (const dimensionId of ["overworld", "nether", "the_end"]) {
    try {
      const dimension = world.getDimension(dimensionId);
      for (const witch of dimension.getEntities({ tags: [ALLY_TAG] })) {
        if (witch.typeId === "minecraft:witch" && getOwnerId(witch) === player.id) {
          applyWitchFollowDistance(witch, distance);
          if (witch.hasTag(WITCH_HEALING_TAG)) {
            try { witch.triggerEvent(`stick_ally:heal_owner_${cooldown}`); } catch {}
          }
        }
      }
    } catch {}
  }
}

async function openAllySettings(player) {
  try {
    const form = new ActionFormData()
      .title("Ally Settings")
      .body("Choose which ally setting you want to change.")
      .button("Witch Settings");
    const response = await form.show(player);
    if (response.canceled) return;
    if (response.selection === 0) await openWitchSettings(player);
  } catch {
    player.sendMessage("§cCould not open Ally Settings. Please try again.");
  }
}

async function openWitchSettings(player) {
  const current = getWitchFollowDistance(player);
  const currentCooldown = getWitchHealCooldown(player);
  try {
    const form = new ModalFormData()
      .title("Witch Settings")
      .label("These settings affect only your recruited witches.")
      .slider("Witch follow distance (blocks)", 8, 10, {
        valueStep: 1,
        defaultValue: current,
      })
      .slider("Healing potion cooldown (seconds)", 1, 10, {
        valueStep: 1,
        defaultValue: currentCooldown,
      })
      .submitButton("Save Settings");
    const response = await form.show(player);
    if (response.canceled || !response.formValues) return;
    const distance = Math.max(8, Math.min(10, Math.round(Number(response.formValues[1]) || 10)));
    const cooldown = Math.max(1, Math.min(10, Math.round(Number(response.formValues[2]) || 5)));
    player.setDynamicProperty(WITCH_FOLLOW_PROP, distance);
    player.setDynamicProperty(WITCH_HEAL_COOLDOWN_PROP, cooldown);
    applyWitchSettingToOwnedWitches(player, distance, cooldown);
    player.sendMessage(`§aWitch follow distance saved: §e${distance} blocks§a.`);
    player.sendMessage(`§aWitch healing potion cooldown saved: §e${cooldown} seconds§a. Your currently healing witches are updated immediately.`);
  } catch (error) {
    player.sendMessage("§cCould not open Witch Settings. Please report this error to the add-on creator.");
  }
}

function isHoldingShovel(player) {
  try {
    const equip = player.getComponent("minecraft:equippable");
    const item = equip?.getEquipment(EquipmentSlot.Mainhand);
    return Boolean(item?.hasTag("minecraft:is_shovel"));
  } catch {
    return false;
  }
}

function startArmorDirector(mob, player) {
  if (!mob?.isValid || !player?.isValid || getOwnerId(mob) !== player.id) return;
  if (!ARMOR_DIRECTOR_MOBS.has(mob.typeId)) {
    player.onScreenDisplay.setActionBar("§cThis ally does not naturally support equipment pickup.");
    return;
  }
  if (mob.hasTag(ARMOR_DIRECTOR_TAG)) {
    player.onScreenDisplay.setActionBar("§eThis ally is already looking for an Iron Pressure Plate.");
    return;
  }
  try {
    mob.addTag(ARMOR_DIRECTOR_TAG);
    mob.triggerEvent("stick_ally:armor_direct");
    armorOrders.set(mob.id, { ownerId: player.id, startedAt: system.currentTick });
    player.onScreenDisplay.setActionBar("§aAlly directed to the nearest Heavy Weighted Iron Pressure Plate.");
  } catch {
    try { mob.removeTag(ARMOR_DIRECTOR_TAG); } catch {}
    armorOrders.delete(mob.id);
    player.onScreenDisplay.setActionBar("§cCould not start Ally Armor Director for this mob.");
  }
}

function isMobOnIronPressurePlate(mob) {
  // move_to_block can stop a mob at the edge of its goal block. Detect overlap
  // with the plate's full block footprint instead of requiring its center to
  // be almost exactly over the plate center. Scan a little vertically because
  // Entity.location can sit at different heights relative to the mob's feet.
  try {
    const loc = mob.location;
    const bx = Math.floor(loc.x);
    const by = Math.floor(loc.y);
    const bz = Math.floor(loc.z);
    for (let y = by - 2; y <= by + 1; y++) {
      for (let x = bx - 1; x <= bx + 1; x++) {
        for (let z = bz - 1; z <= bz + 1; z++) {
          const block = mob.dimension.getBlock({ x, y, z });
          if (block?.typeId !== "minecraft:heavy_weighted_pressure_plate") continue;

          // Treat the mob as a body with a little width: its center need only
          // overlap the plate's 1x1 footprint, with a small safety margin.
          const nearestX = Math.max(x, Math.min(loc.x, x + 1));
          const nearestZ = Math.max(z, Math.min(loc.z, z + 1));
          const dx = loc.x - nearestX;
          const dz = loc.z - nearestZ;
          const horizontalOverlap = (dx * dx + dz * dz) <= 0.45 * 0.45;
          const verticalNearPlate = Math.abs(loc.y - (y + 1)) <= 1.35;
          if (horizontalOverlap && verticalNearPlate) return true;
        }
      }
    }
  } catch {}
  return false;
}

function clearStaleArmorOrders() {
  for (const dimensionId of ["overworld", "nether", "the_end"]) {
    try {
      const dimension = world.getDimension(dimensionId);
      for (const mob of dimension.getEntities({ tags: [ALLY_TAG] })) {
        if (!mob.hasTag(ARMOR_DIRECTOR_TAG)) continue;
        try { mob.triggerEvent("stick_ally:armor_arrived"); } catch {}
        try { mob.removeTag(ARMOR_DIRECTOR_TAG); } catch {}
      }
    } catch {}
  }
  armorOrders.clear();
}

const WITCH_DEBUG = false;
const appliedCooldown = new Map();
const appliedFollow = new Map();
const lastThrow = new Map();
const debugState = new Map();

function witchDebug(owner, text) {
  if (!WITCH_DEBUG) return;
  try { owner.sendMessage(`§7[Witch debug] ${text}`); } catch {}
}

function reportWitchState(witch, owner) {
  let linked = "unknown";
  try {
    const id = witch.getComponent("minecraft:tameable")?.tamedToPlayerId;
    linked = id === owner.id ? "yes" : "NO";
  } catch {}
  const a = witch.location, b = owner.location;
  const dist = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const status = witch.hasTag("stick_ally_got_owner") ? "OWNER acquired"
    : witch.hasTag("stick_ally_got_target") ? "a target acquired, owner NOT confirmed"
    : "no target event yet";
  const last = debugState.get(witch.id);
  if (!last || last.status !== status || system.currentTick - last.tick >= 100) {
    debugState.set(witch.id, { status, tick: system.currentTick });
    witchDebug(owner, `${status}, distance=${dist.toFixed(1)}, owner link=${linked}`);
  }
}

function updateWitchHealing() {
  for (const dimensionId of ["overworld", "nether", "the_end"]) {
    try {
      const dimension = world.getDimension(dimensionId);
      for (const witch of dimension.getEntities({ tags: [ALLY_TAG] })) {
        if (witch.typeId !== "minecraft:witch") continue;
        const ownerId = getOwnerId(witch);
        let owner;
        try { owner = ownerId ? world.getEntity(ownerId) : undefined; } catch {}
        if (!owner?.isValid || owner.typeId !== "minecraft:player" || owner.dimension.id !== witch.dimension.id) {
          if (witch.hasTag(WITCH_HEALING_TAG)) {
            try { witch.triggerEvent("stick_ally:resume_combat"); } catch {}
            try { witch.removeTag(WITCH_HEALING_TAG); } catch {}
          }
          continue;
        }
        const health = owner.getComponent("minecraft:health");
        if (!health || !health.effectiveMax) continue;
        const ratio = health.currentValue / health.effectiveMax;
        const healing = witch.hasTag(WITCH_HEALING_TAG);
        const follow = getWitchFollowDistance(owner);
        if (appliedFollow.get(witch.id) !== follow) {
          applyWitchFollowDistance(witch, follow);
          appliedFollow.set(witch.id, follow);
        }
        const cooldown = getWitchHealCooldown(owner);
        // Also catches witches that were unloaded when the slider was saved.
        const stale = healing && ratio <= 0.8 && appliedCooldown.get(witch.id) !== cooldown;
        if ((ratio < 0.5 && !healing) || stale) {
          try {
            if (!healing) {
              witch.removeTag("stick_ally_got_target");
              witch.removeTag("stick_ally_got_owner");
              lastThrow.delete(witch.id);
            }
            witch.triggerEvent(`stick_ally:heal_owner_${cooldown}`);
            witch.addTag(WITCH_HEALING_TAG);
            appliedCooldown.set(witch.id, cooldown);
            debugState.delete(witch.id);
            witchDebug(owner, healing
              ? `Cooldown ${cooldown}s sent to healing witch`
              : `HEALING MODE on. Your health ${Math.round(ratio * 100)}%, cooldown ${cooldown}s`);
          } catch (error) { witchDebug(owner, `Could not start healing: ${error}`); }
        } else if (ratio > 0.8 && witch.hasTag(WITCH_HEALING_TAG)) {
          try { witch.triggerEvent("stick_ally:resume_combat"); } catch {}
          try { witch.removeTag(WITCH_HEALING_TAG); } catch {}
          witchDebug(owner, "Healing mode off, back to normal combat.");
        }
        if (witch.hasTag(WITCH_HEALING_TAG)) reportWitchState(witch, owner);
      }
    } catch {}
  }
}

// Report a throw only when the potion's own shooter is a healing allied witch.
world.afterEvents.entitySpawn.subscribe((event) => {
  const projectile = event.entity;
  try {
    if (!projectile?.isValid || projectile.typeId !== "minecraft:splash_potion") return;
    const witch = projectile.getComponent("minecraft:projectile")?.owner;
    if (!witch?.isValid || witch.typeId !== "minecraft:witch" || !witch.hasTag(WITCH_HEALING_TAG)) {
      if (!WITCH_DEBUG || witch?.typeId === "minecraft:player") return;
      for (const near of projectile.dimension.getEntities({ tags: [WITCH_HEALING_TAG], location: projectile.location, maxDistance: 3 })) {
        const o = world.getEntity(getOwnerId(near) ?? "");
        if (o?.isValid) witchDebug(o, "A potion appeared by your witch, but its thrower could not be confirmed.");
      }
      return;
    }
    const owner = world.getEntity(getOwnerId(witch) ?? "");
    if (!owner?.isValid) return;
    const previous = lastThrow.get(witch.id);
    lastThrow.set(witch.id, system.currentTick);
    const gap = previous === undefined ? "" : ` (${((system.currentTick - previous) / 20).toFixed(1)}s since last)`;
    owner.sendMessage(`§aYour allied witch threw a healing potion!${gap}`);
    const before = owner.getComponent("minecraft:health")?.currentValue;
    system.runTimeout(() => {
      try {
        const after = owner.getComponent("minecraft:health")?.currentValue;
        witchDebug(owner, `Health at throw ${before?.toFixed(1)}, 1.5s later ${after?.toFixed(1)}`);
      } catch {}
    }, 30);
  } catch (error) {
    if (WITCH_DEBUG) console.warn(`Witch throw check: ${error}`);
  }
});

function sendSingleAllyCost(player, mobName) {
  const requested = String(mobName).trim().replace(/\s+/g, "_").toLowerCase();
  const normalized = requested.startsWith("minecraft:")
    ? requested
    : `minecraft:${requested}`;
  const entry = RECRUITMENT_COSTS.get(normalized);
  if (entry) {
    player.sendMessage(`§a${entry[0]} costs §e${entry[1]} XP levels§a to recruit.`);
  } else if (requested === "slime" || requested === "minecraft:slime") {
    player.sendMessage("§cSlime cannot be recruited because splitting can create unowned new mobs.");
  } else if (requested === "zombie_villager" || requested === "minecraft:zombie_villager") {
    player.sendMessage("§cRegular Zombie Villager is not used in this pack. Only Zombie Villager V2 is eligible.");
  } else {
    player.sendMessage("§cThat mob is not on the PVP stick alley v2.2 recruitment list.");
  }
}

// Stable Script API custom commands. Any permission + cheatsRequired:false
// allows ordinary players to use these commands without enabling cheats.
system.beforeEvents.startup.subscribe((init) => {
  const registry = init.customCommandRegistry;

  registry.registerCommand(
    {
      name: "ally:help",
      description: "Show PVP stick alley help and command instructions.",
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: false,
    },
    (origin) => {
      const player = origin.sourceEntity;
      if (!player || player.typeId !== "minecraft:player") {
        return {
          status: CustomCommandStatus.Failure,
          message: "This command can only be used by a player.",
        };
      }
      system.run(() => sendAllyHelp(player));
      return { status: CustomCommandStatus.Success };
    }
  );

  registry.registerCommand(
    {
      name: "ally:cost",
      description: "Show all ally recruitment costs or the cost for one mob.",
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: false,
      optionalParameters: [
        { type: CustomCommandParamType.String, name: "mob_name" },
      ],
    },
    (origin, mobName) => {
      const player = origin.sourceEntity;
      if (!player || player.typeId !== "minecraft:player") {
        return {
          status: CustomCommandStatus.Failure,
          message: "This command can only be used by a player.",
        };
      }
      system.run(() => {
        if (mobName === undefined || String(mobName).trim() === "") {
          sendAllyCostList(player);
        } else {
          sendSingleAllyCost(player, mobName);
        }
      });
      return { status: CustomCommandStatus.Success };
    }
  );

  registry.registerCommand(
    {
      name: "ally:info",
      description: "Explain PVP stick alley features and limitations.",
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: false,
    },
    (origin) => {
      const player = origin.sourceEntity;
      if (!player || player.typeId !== "minecraft:player") {
        return { status: CustomCommandStatus.Failure, message: "This command can only be used by a player." };
      }
      system.run(() => sendAllyInfo(player));
      return { status: CustomCommandStatus.Success };
    }
  );

  registry.registerCommand(
    {
      name: "ally:settings",
      description: "Open the allied mob settings menu.",
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: false,
    },
    (origin) => {
      const player = origin.sourceEntity;
      if (!player || player.typeId !== "minecraft:player") {
        return { status: CustomCommandStatus.Failure, message: "This command can only be used by a player." };
      }
      system.run(() => openAllySettings(player));
      return { status: CustomCommandStatus.Success };
    }
  );

  registry.registerCommand(
    {
      name: "ally:witchsettings",
      description: "Open your personal allied witch follow-distance settings.",
      permissionLevel: CommandPermissionLevel.Any,
      cheatsRequired: false,
    },
    (origin) => {
      const player = origin.sourceEntity;
      if (!player || player.typeId !== "minecraft:player") {
        return { status: CustomCommandStatus.Failure, message: "This command can only be used by a player." };
      }
      system.run(() => openWitchSettings(player));
      return { status: CustomCommandStatus.Success };
    }
  );
});
world.afterEvents.playerSpawn.subscribe((event) => {
  const player = event.player;
  system.runTimeout(() => {
    if (player?.isValid) applyWitchSettingToOwnedWitches(player, getWitchFollowDistance(player));
  }, 20);
});

function getOwnerId(entity) {
  if (!entity) return undefined;
  try {
    if (!entity.hasTag(ALLY_TAG)) return undefined;
    const owner = entity.getDynamicProperty(OWNER_PROP);
    return typeof owner === "string" ? owner : undefined;
  } catch {
    return undefined;
  }
}

function isAllyOf(entity, playerId) {
  return getOwnerId(entity) === playerId;
}

// Existing allied Creakings may have been recruited before the owner-aware
// gaze rules were installed. Reapply the tame event once per loaded ally so
// any old player target/frozen state is cleared without repeatedly interrupting combat.
function migrateOwnedCreakings() {
  for (const dimensionId of ["overworld", "nether", "the_end"]) {
    try {
      const dimension = world.getDimension(dimensionId);
      const creakings = dimension.getEntities({
        type: "minecraft:creaking",
        tags: [ALLY_TAG],
      });
      for (const creaking of creakings) {
        try {
          if (!creaking.isValid || creaking.hasTag(CREAKING_OWNER_GAZE_MIGRATION_TAG)) continue;
          const ownerId = getOwnerId(creaking);
          if (!ownerId) continue;

          // The native owner is normally already saved; this safely covers any
          // older recruited Creaking whose native tame call did not complete.
          try {
            const owner = world.getEntity(ownerId);
            if (owner?.isValid) {
              creaking.getComponent("minecraft:tameable")?.tame(owner);
            }
          } catch {}

          creaking.triggerEvent("stick_ally:on_tame");
          creaking.addTag(CREAKING_OWNER_GAZE_MIGRATION_TAG);
        } catch {}
      }
    } catch {}
  }
}

system.runTimeout(migrateOwnedCreakings, 40);
system.runInterval(migrateOwnedCreakings, 100);

function isHoldingStick(player) {
  try {
    const equip = player.getComponent("minecraft:equippable");
    return equip?.getEquipment(EquipmentSlot.Mainhand)?.typeId === "minecraft:stick";
  } catch {
    return false;
  }
}

function removeProjectileLater(projectile) {
  if (!projectile) return;
  system.run(() => {
    try {
      if (projectile.isValid) projectile.remove();
    } catch {}
  });
}

function releaseAllyToWild(mob, player) {
  const dim = mob.dimension;
  const typeId = mob.typeId;
  const loc = { ...mob.location };
  const head = mob.getHeadLocation();
  const rot = mob.getRotation();
  const oldName = mob.nameTag;
  const oldHp = mob.getComponent("minecraft:health")?.currentValue;

  const savedEquip = [];
  try {
    const equip = mob.getComponent("minecraft:equippable");
    if (equip) {
      for (const slot of EQUIP_SLOTS) {
        const item = equip.getEquipment(slot);
        if (item) savedEquip.push([slot, item.clone()]);
      }
    }
  } catch {}

  const fresh = dim.spawnEntity(typeId, loc);
  ignoreRecruitIds.add(fresh.id);
  system.runTimeout(() => ignoreRecruitIds.delete(fresh.id), 4);

  try { fresh.setRotation(rot); } catch {}
  if (oldName && oldName !== "§a[Ally]") {
    fresh.nameTag = oldName;
  }

  if (savedEquip.length > 0) {
    try {
      const freshEquip = fresh.getComponent("minecraft:equippable");
      if (freshEquip) {
        for (const [slot, item] of savedEquip) {
          freshEquip.setEquipment(slot, item);
        }
      }
    } catch {}
  }

  try {
    const freshHp = fresh.getComponent("minecraft:health");
    if (freshHp) {
      const maxHp = freshHp.effectiveMax;
      const targetHp =
        oldHp !== undefined ? Math.min(Math.max(oldHp, 1), maxHp) : maxHp;
      freshHp.setCurrentValue(targetHp <= 1 && maxHp >= 2 ? 2 : targetHp);
    }
  } catch {}

  allyCooldowns.delete(mob.id);
  mob.remove();

  try { fresh.lookAt(player.getHeadLocation()); } catch {}
  try {
    fresh.applyDamage(1, {
      cause: EntityDamageCause.entityAttack,
      damagingEntity: player,
    });
  } catch {}

  try {
    dim.spawnParticle("minecraft:villager_angry", {
      x: head.x,
      y: head.y + 0.5,
      z: head.z,
    });
  } catch {}
  player.playSound("random.pop");
  player.onScreenDisplay.setActionBar("§cAlly released — it's hostile again!");
}

// 1. Recruit/release on stick hit + block owner & same-owner friendly fire
world.beforeEvents.entityHurt.subscribe((event) => {
  const victim = event.hurtEntity;
  const source = event.damageSource;
  const attacker = source.damagingEntity;
  const projectile = source.damagingProjectile;

  if (victim && ignoreRecruitIds.has(victim.id)) {
    return;
  }

  if (
    attacker?.typeId === "minecraft:player" &&
    source.cause === EntityDamageCause.entityAttack &&
    isHoldingShovel(attacker) &&
    getOwnerId(victim) === attacker.id
  ) {
    // The shovel is a deliberate Ally Armor Director tool, never a damaging hit.
    event.cancel = true;
    const player = attacker;
    const mob = victim;
    system.run(() => {
      try {
        if (mob.isValid && player.isValid) startArmorDirector(mob, player);
      } catch {}
    });
    return;
  }

  if (
    attacker?.typeId === "minecraft:player" &&
    source.cause === EntityDamageCause.entityAttack &&
    isHoldingStick(attacker) &&
    isEligibleRecruitmentMob(victim)
  ) {
    event.cancel = true;
    const player = attacker;
    const mob = victim;

    system.run(() => {
      try {
        if (!modeLoaded) loadMode();
        if (!mob.isValid || !player.isValid) return;

        const currentOwner = getOwnerId(mob);

        if (currentOwner === player.id && player.isSneaking) {
          releaseAllyToWild(mob, player);
          return;
        }

        if (currentOwner === player.id) {
          const modeLabel = pvpEnabled ? "PvP Mode" : "PvE Mode";
          player.onScreenDisplay.setActionBar(
            `§aAlready your ally! §7(${modeLabel} — Sneak + hit to release)`
          );
          return;
        }

        if (currentOwner && currentOwner !== player.id) {
          player.onScreenDisplay.setActionBar("§cThat mob belongs to another player.");
          return;
        }

        const cost = getRecruitmentCost(mob.typeId);
        if (cost === undefined) return;

        const specialLimit = SPECIAL_ALLY_LIMITS.get(mob.typeId);
        if (specialLimit !== undefined && countOwnedType(player, mob.typeId) >= specialLimit) {
          player.onScreenDisplay.setActionBar(
            mob.typeId === "minecraft:creaking"
              ? "§cYou can only own one Creaking at a time."
              : "§cYou can only own one Warden at a time."
          );
          return;
        }

        if (player.level < cost) {
          player.onScreenDisplay.setActionBar(
            `§cYou need ${cost} XP levels to recruit this mob.`
          );
          return;
        }

        let target = mob;
        if (mob.typeId === "minecraft:warden") {
          const wDim = mob.dimension;
          const wLoc = { ...mob.location };
          const wRot = mob.getRotation();
          const wName = mob.nameTag;
          const wHp = mob.getComponent("minecraft:health")?.currentValue;
          const freshWarden = wDim.spawnEntity("minecraft:warden", wLoc);
          try { freshWarden.setRotation(wRot); } catch {}
          if (wName) freshWarden.nameTag = wName;
          try {
            const hpComp = freshWarden.getComponent("minecraft:health");
            if (hpComp && wHp !== undefined) {
              hpComp.setCurrentValue(Math.min(Math.max(wHp, 1), hpComp.effectiveMax));
            }
          } catch {}
          mob.remove();
          target = freshWarden;
        }

        target.addTag(ALLY_TAG);
        target.setDynamicProperty(OWNER_PROP, player.id);
        if (!target.nameTag) target.nameTag = "§a[Ally]";

        try {
          player.addLevels(-cost);
        } catch {
          try {
            target.removeTag(ALLY_TAG);
            target.setDynamicProperty(OWNER_PROP, undefined);
            if (target.nameTag === "§a[Ally]") target.nameTag = "";
          } catch {}
          player.onScreenDisplay.setActionBar("§cRecruitment failed. No XP was charged.");
          return;
        }

        let tamedNatively = false;
        try {
          const tameable = target.getComponent("minecraft:tameable");
          if (tameable) {
            tamedNatively = tameable.tame(player);
          }
        } catch {}

        try { target.triggerEvent("minecraft:on_calm"); } catch {}
        try { target.triggerEvent("stick_ally:on_tame"); } catch {}
        if (target.typeId === "minecraft:witch") {
          applyWitchFollowDistance(target, getWitchFollowDistance(player));
        }

        const head = target.getHeadLocation();
        target.dimension.spawnParticle("minecraft:heart_particle", {
          x: head.x,
          y: head.y + 0.5,
          z: head.z,
        });
        player.playSound("random.orb");
        const modeLabel = pvpEnabled ? "PvP Mode" : "PvE Mode";
        player.onScreenDisplay.setActionBar(
          tamedNatively
            ? `§aAllied & defending you! §7(-${cost} levels, ${modeLabel})`
            : `§aAllied! §7(-${cost} levels, ${modeLabel})`
        );
      } catch {}
    });
    return;
  }

  // Always block damage from an ally to its own owner
  if (victim?.typeId === "minecraft:player" && isAllyOf(attacker, victim.id)) {
    event.cancel = true;
    if (attacker.typeId === "minecraft:witch" && projectile?.typeId === "minecraft:splash_potion") {
      system.run(() => witchDebug(victim, "Potion hit you directly; leaving it to apply."));
      return;
    }
    removeProjectileLater(projectile);
    return;
  }

  // Always block friendly fire between allies owned by the SAME player
  const victimOwner = getOwnerId(victim);
  const attackerOwner = getOwnerId(attacker);
  if (victimOwner && victimOwner === attackerOwner) {
    event.cancel = true;
    removeProjectileLater(projectile);
    return;
  }

  // In PvE mode, also block ally damage against OTHER players
  if (!pvpEnabled && victim?.typeId === "minecraft:player" && attackerOwner) {
    event.cancel = true;
    removeProjectileLater(projectile);
  }
});

// 2. Cancel explosions from allied mobs
world.beforeEvents.explosion.subscribe((event) => {
  try {
    // Allied creepers must be allowed to complete their normal explosion.
    // Keep the existing explosion protection for every other allied mob.
    if (
      event.source?.hasTag(ALLY_TAG) &&
      event.source.typeId !== "minecraft:creeper"
    ) {
      event.cancel = true;
    }
  } catch {}
});

// 3. Record attackers that hurt a player (includes other players when PvP is ON)
world.afterEvents.entityHurt.subscribe((event) => {
  if (!modeLoaded) loadMode();
  const victim = event.hurtEntity;
  if (victim?.typeId !== "minecraft:player") return;

  const attacker = event.damageSource.damagingEntity;
  if (!attacker || attacker.id === victim.id) return;
  if (isAllyOf(attacker, victim.id)) return;

  const attackerIsPlayer = attacker.typeId === "minecraft:player";
  const attackerOwner = getOwnerId(attacker);
  const attackerIsEnemyAlly = Boolean(attackerOwner && attackerOwner !== victim.id);
  const attackerIsHostile = isRecruitableHostile(attacker);

  if (pvpEnabled) {
    if (!attackerIsPlayer && !attackerIsEnemyAlly && !attackerIsHostile) return;
  } else {
    if (attackerIsPlayer || attackerIsEnemyAlly || !attackerIsHostile) return;
  }

  playerThreats.set(victim.id, {
    attackerId: attacker.id,
    expiresAt: system.currentTick + DEFENSE_DURATION_TICKS,
  });
});

// 4. Actively direct allies to fight whoever hurt their owner
system.runInterval(() => {
  const now = system.currentTick;

  if (now % 100 === 0) {
    for (const [allyId, readyTick] of allyCooldowns) {
      if (readyTick <= now) allyCooldowns.delete(allyId);
    }
  }

  for (const [playerId, threat] of playerThreats) {
    if (now > threat.expiresAt) {
      playerThreats.delete(playerId);
      continue;
    }

    let player;
    let attacker;
    try {
      player = world.getEntity(playerId);
      attacker = world.getEntity(threat.attackerId);
    } catch {
      playerThreats.delete(playerId);
      continue;
    }

    if (
      !player?.isValid ||
      !attacker?.isValid ||
      player.dimension.id !== attacker.dimension.id
    ) {
      playerThreats.delete(playerId);
      continue;
    }

    // Extra safety: if PvE mode is active, never direct allies at players
    if (!pvpEnabled && attacker.typeId === "minecraft:player") {
      playerThreats.delete(playerId);
      continue;
    }

    let nearbyAllies;
    try {
      nearbyAllies = player.dimension.getEntities({
        tags: [ALLY_TAG],
        location: player.location,
        maxDistance: DEFENSE_RADIUS,
      });
    } catch {
      continue;
    }

    const attackerPos = attacker.location;

    for (const ally of nearbyAllies) {
      if (!ally.isValid || getOwnerId(ally) !== player.id) continue;
      if (ally.id === attacker.id || attacker.id === player.id) continue;
      if (ally.hasTag(WITCH_HEALING_TAG)) continue;

      try {
        const allyPos = ally.location;
        const dx = attackerPos.x - allyPos.x;
        const dy = attackerPos.y - allyPos.y;
        const dz = attackerPos.z - allyPos.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

        ally.lookAt(attacker.getHeadLocation());

        const isRanged = RANGED_MOBS.has(ally.typeId);
        const attackRange = isRanged ? RANGED_RANGE : MELEE_RANGE;

        if (
          ally.typeId !== "minecraft:shulker" &&
          dist > (isRanged ? 6 : 2.1) &&
          dist > 0.01
        ) {
          const horizDist = Math.sqrt(dx * dx + dz * dz) || 1;
          const speed = 0.22;
          ally.applyImpulse({
            x: (dx / horizDist) * speed,
            y: dy > 0.8 ? 0.08 : 0,
            z: (dz / horizDist) * speed,
          });
        }

        const nextReady = allyCooldowns.get(ally.id) ?? 0;
        if (dist <= attackRange && now >= nextReady) {
          allyCooldowns.set(ally.id, now + ALLY_ATTACK_COOLDOWN);
          attacker.applyDamage(ALLY_ATTACK_DAMAGE, {
            cause: isRanged
              ? EntityDamageCause.projectile
              : EntityDamageCause.entityAttack,
            damagingEntity: ally,
          });
        }
      } catch {}
    }
  }
}, 5);


// Ally Armor Director: monitor arrival and cancel orders that cannot complete.
system.runInterval(() => {
  const now = system.currentTick;
  for (const [mobId, order] of armorOrders) {
    let mob;
    try { mob = world.getEntity(mobId); } catch {}
    if (!mob?.isValid || getOwnerId(mob) !== order.ownerId || !mob.hasTag(ARMOR_DIRECTOR_TAG)) {
      armorOrders.delete(mobId);
      continue;
    }
    if (isMobOnIronPressurePlate(mob)) {
      try { mob.triggerEvent("stick_ally:armor_arrived"); } catch {}
      try { mob.removeTag(ARMOR_DIRECTOR_TAG); } catch {}
      armorOrders.delete(mobId);
      let owner;
      try { owner = world.getEntity(order.ownerId); } catch {}
      if (owner?.isValid) owner.onScreenDisplay.setActionBar("§aYour ally reached an Iron Pressure Plate and returned to normal behavior.");
      continue;
    }
    if (now - order.startedAt >= ARMOR_DIRECTOR_TIMEOUT) {
      try { mob.triggerEvent("stick_ally:armor_arrived"); } catch {}
      try { mob.removeTag(ARMOR_DIRECTOR_TAG); } catch {}
      armorOrders.delete(mobId);
      let owner;
      try { owner = world.getEntity(order.ownerId); } catch {}
      if (owner?.isValid) owner.onScreenDisplay.setActionBar("§eAlly Armor Director cancelled: no reachable Iron Pressure Plate was found nearby.");
    }
  }
}, 10);

// Allied witches switch to healing support below 50% owner health and resume
// their normal combat behavior only after the owner rises above 80%.
system.runInterval(updateWitchHealing, 10);
