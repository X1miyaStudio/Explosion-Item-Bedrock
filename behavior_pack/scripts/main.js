import {
  world,
  system,
  CommandPermissionLevel,
  CustomCommandStatus
} from "@minecraft/server";
import { ModalFormData, FormCancelationReason } from "@minecraft/server-ui";

const PROP_ENABLED = "x1_ei_enabled";
const PROP_SAFE = "x1_ei_safe";
const PROP_FIRE = "x1_ei_fire";
const PROP_MULT = "x1_ei_mult";
const PROP_LANG = "x1_ei_lang";

const MAX_ARMED = 24;
const armed = new Map();       // entityId -> { entity, dim, fuseTicks, power, tier }
const recentCraters = [];      // { dimId, x, y, z, expireTick }

const ENDGAME_ITEMS = new Set([
  "minecraft:nether_star", "minecraft:dragon_egg", "minecraft:beacon",
  "minecraft:elytra", "minecraft:totem_of_undying", "minecraft:heavy_core",
  "minecraft:netherite_block", "minecraft:netherite_ingot", "minecraft:netherite_sword",
  "minecraft:netherite_pickaxe", "minecraft:netherite_axe", "minecraft:netherite_chestplate",
  "minecraft:enchanted_golden_apple", "minecraft:mace", "minecraft:trident"
]);

const EPIC_ITEMS = new Set([
  "minecraft:diamond", "minecraft:diamond_block", "minecraft:emerald", "minecraft:emerald_block",
  "minecraft:ancient_debris", "minecraft:netherite_scrap", "minecraft:wither_skeleton_skull",
  "minecraft:end_crystal", "minecraft:tnt", "minecraft:golden_apple", "minecraft:shulker_box"
]);

const RARE_ITEMS = new Set([
  "minecraft:gold_ingot", "minecraft:gold_block", "minecraft:obsidian", "minecraft:crying_obsidian",
  "minecraft:ender_pearl", "minecraft:ender_eye", "minecraft:blaze_rod", "minecraft:ghast_tear",
  "minecraft:redstone_block", "minecraft:lapis_block", "minecraft:iron_block", "minecraft:amethyst_shard"
]);

const UNCOMMON_ITEMS = new Set([
  "minecraft:iron_ingot", "minecraft:copper_ingot", "minecraft:coal", "minecraft:redstone",
  "minecraft:lapis_lazuli", "minecraft:gunpowder", "minecraft:quartz", "minecraft:slime_ball"
]);

const MSG = {
  en: {
    uiTitle: "Explosion Item v2 Settings",
    uiEnabled: "Enable Armed Dropped Items",
    uiSafe: "Safe World Mode (No Block Damage)",
    uiFire: "Explosions Set Fire",
    uiMult: "Explosion Power Multiplier (%)",
    uiLang: "Language",
    saved: "§6[Explosion Item] §aSettings updated!",
    playerOnly: "This command can only be run by a player.",
    endgameWarn: "§4§l⚠ HIGH-ENERGY DROP ARMED! TAKE COVER!"
  },
  ru: {
    uiTitle: "Настройки Explosion Item v2",
    uiEnabled: "Включить взрывные предметы",
    uiSafe: "Безопасный мир (без разрушения блоков)",
    uiFire: "Огонь от взрывов",
    uiMult: "Множитель мощности взрыва (%)",
    uiLang: "Язык",
    saved: "§6[Explosion Item] §aНастройки сохранены!",
    playerOnly: "Эту команду может выполнять только игрок.",
    endgameWarn: "§4§l⚠ ОПАСНЫЙ ПРЕДМЕТ ВЗВЕДЁН! В УКРЫТИЕ!"
  }
};

function getCfg() {
  const enabled = world.getDynamicProperty(PROP_ENABLED);
  const safe = world.getDynamicProperty(PROP_SAFE);
  const fire = world.getDynamicProperty(PROP_FIRE);
  const mult = world.getDynamicProperty(PROP_MULT);
  const lang = world.getDynamicProperty(PROP_LANG) === "ru" ? "ru" : "en";
  return {
    enabled: enabled === undefined ? true : Boolean(enabled),
    safe: safe === undefined ? false : Boolean(safe),
    fire: fire === undefined ? false : Boolean(fire),
    mult: typeof mult === "number" ? mult : 100,
    lang
  };
}

function isNearRecentCrater(dimId, loc) {
  const now = system.currentTick;
  for (let i = recentCraters.length - 1; i >= 0; i--) {
    const c = recentCraters[i];
    if (c.expireTick < now) {
      recentCraters.splice(i, 1);
      continue;
    }
    if (c.dimId !== dimId) continue;
    const dx = loc.x - c.x;
    const dy = loc.y - c.y;
    const dz = loc.z - c.z;
    if (dx * dx + dy * dy + dz * dz <= c.r2) return true;
  }
  return false;
}

function computeBlastSpec(stack, multPct) {
  const id = stack.typeId;
  let base = 1.6;
  let fuse = 44;
  let tier = 0;

  if (ENDGAME_ITEMS.has(id)) {
    base = 11.0; fuse = 96; tier = 4;
  } else if (EPIC_ITEMS.has(id) || id.includes("diamond_") || id.includes("netherite_")) {
    base = 6.5; fuse = 78; tier = 3;
  } else if (RARE_ITEMS.has(id) || id.includes("gold_")) {
    base = 4.2; fuse = 64; tier = 2;
  } else if (UNCOMMON_ITEMS.has(id) || id.includes("iron_")) {
    base = 2.6; fuse = 54; tier = 1;
  }

  const stackBonus = stack.amount > 1 ? Math.log2(stack.amount) * 0.7 : 0;
  const power = Math.min(18.0, Math.max(1.0, (base + stackBonus) * (multPct / 100)));
  return { power, fuse, tier };
}

world.afterEvents.entitySpawn.subscribe((ev) => {
  const ent = ev.entity;
  if (!ent || ent.typeId !== "minecraft:item") return;
  const cfg = getCfg();
  if (!cfg.enabled) return;
  if (armed.size >= MAX_ARMED) return;

  // Delay 2 ticks so item stack & velocity initialize cleanly
  system.runTimeout(() => {
    if (!ent.isValid) return;
    if (armed.has(ent.id) || armed.size >= MAX_ARMED) return;
    if (isNearRecentCrater(ent.dimension.id, ent.location)) return;

    const comp = ent.getComponent("minecraft:item");
    if (!comp || !comp.itemStack) return;

    const spec = computeBlastSpec(comp.itemStack, cfg.mult);
    armed.set(ent.id, {
      entity: ent,
      dim: ent.dimension,
      fuse: spec.fuse,
      power: spec.power,
      tier: spec.tier
    });

    if (spec.tier >= 3) {
      const t = MSG[cfg.lang];
      for (const p of world.getAllPlayers()) {
        if (p.dimension.id !== ent.dimension.id) continue;
        const dx = p.location.x - ent.location.x;
        const dz = p.location.z - ent.location.z;
        if (dx * dx + dz * dz <= 36 * 36) {
          p.onScreenDisplay.setActionBar(t.endgameWarn);
          p.playSound("random.fuse", { volume: 0.9, pitch: 0.9 });
        }
      }
    }
  }, 2);
});

// Tick armed fuses every 4 ticks
system.runInterval(() => {
  if (armed.size === 0) return;
  const cfg = getCfg();

  for (const [id, data] of armed.entries()) {
    const ent = data.entity;
    if (!ent.isValid) {
      armed.delete(id);
      continue;
    }

    data.fuse -= 4;
    const loc = ent.location;

    if (data.fuse > 0) {
      const sec = (data.fuse / 20).toFixed(1);
      const col = data.fuse <= 16 ? "§c§l" : data.fuse <= 36 ? "§6" : "§e";
      try {
        ent.nameTag = `${col}💣 ${sec}s`;
        data.dim.spawnParticle(
          data.tier >= 3 ? "minecraft:lava_particle" : "minecraft:basic_smoke_particle",
          { x: loc.x, y: loc.y + 0.35, z: loc.z }
        );
      } catch {}
      continue;
    }

    // Detonate!
    armed.delete(id);
    const craterRadius = Math.max(5, data.power + 3.5);
    recentCraters.push({
      dimId: data.dim.id,
      x: loc.x,
      y: loc.y,
      z: loc.z,
      r2: craterRadius * craterRadius,
      expireTick: system.currentTick + 16
    });

    try {
      ent.remove();
      data.dim.createExplosion(loc, data.power, {
        breaksBlocks: !cfg.safe,
        causesFire: cfg.fire || data.tier >= 4,
        allowUnderwater: false
      });
      if (data.tier >= 3) {
        data.dim.spawnEntity("minecraft:lightning_bolt", loc);
      }
    } catch {}
  }
}, 4);

function showExplosionMenu(player, retriesLeft = 20) {
  const cfg = getCfg();
  const t = MSG[cfg.lang];
  const form = new ModalFormData()
    .title(t.uiTitle)
    .toggle(t.uiEnabled, { defaultValue: cfg.enabled })
    .toggle(t.uiSafe, { defaultValue: cfg.safe })
    .toggle(t.uiFire, { defaultValue: cfg.fire })
    .slider(t.uiMult, 50, 200, { valueStep: 25, defaultValue: cfg.mult })
    .dropdown(t.uiLang, ["English", "Русский"], { defaultValueIndex: cfg.lang === "ru" ? 1 : 0 });

  form.show(player).then((res) => {
    if (res.canceled) {
      if (res.cancelationReason === FormCancelationReason.UserBusy && retriesLeft > 0) {
        system.runTimeout(() => showExplosionMenu(player, retriesLeft - 1), 5);
      }
      return;
    }
    if (!res.formValues) return;
    const [enabled, safe, fire, mult, langIdx] = res.formValues;
    const newLang = langIdx === 1 ? "ru" : "en";
    world.setDynamicProperty(PROP_ENABLED, Boolean(enabled));
    world.setDynamicProperty(PROP_SAFE, Boolean(safe));
    world.setDynamicProperty(PROP_FIRE, Boolean(fire));
    world.setDynamicProperty(PROP_MULT, Number(mult));
    world.setDynamicProperty(PROP_LANG, newLang);
    player.sendMessage(MSG[newLang].saved);
  }).catch(() => {});
}

system.beforeEvents.startup.subscribe(({ customCommandRegistry }) => {
  customCommandRegistry.registerCommand(
    {
      name: "x1miya:explosionitem",
      description: "Open Explosion Item v2 settings (Safe World, Power, Enable/Disable, EN/RU)",
      permissionLevel: CommandPermissionLevel.GameDirectors,
      cheatsRequired: false
    },
    (origin) => {
      const player = origin.sourceEntity;
      if (!player || player.typeId !== "minecraft:player") {
        return { status: CustomCommandStatus.Failure, message: MSG[getCfg().lang].playerOnly };
      }
      system.runTimeout(() => showExplosionMenu(player), 4);
      return { status: CustomCommandStatus.Success };
    }
  );
});
