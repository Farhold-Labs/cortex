'use strict';

// The 5e (2024) numbers a sheet works out on the device, and the generic
// sheet's {field} dice (v2.159.0). Wrong numbers here are wrong rolls, so the
// rules tables are checked against SRD 5.2.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = () => import('../client/src/ttrpg/dnd5e2024.js');
const generic = () => import('../client/src/ttrpg/generic.js');

test('5e: modifiers, proficiency, saves, skills, passive Perception', async () => {
  const { blankSheet, derive, mod, profBonus } = await rules();
  assert.deepEqual([1, 8, 9, 10, 11, 15, 20, 30].map(mod), [-5, -1, -1, 0, 0, 2, 5, 10]);
  assert.deepEqual([1, 4, 5, 8, 9, 12, 13, 16, 17, 20].map(profBonus), [2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
  const s = blankSheet('Vex');
  s.classes = [{ name: 'Rogue', level: 5 }];
  s.abilities = { str: 8, dex: 18, con: 14, int: 12, wis: 13, cha: 10 };
  s.saveProf = { dex: true, int: true };
  s.skills = { stealth: 2, perception: 1 };
  const d = derive(s);
  assert.equal(d.level, 5); assert.equal(d.prof, 3);
  assert.equal(d.saves.dex, 7); assert.equal(d.saves.str, -1);
  assert.equal(d.skills.stealth, 10); assert.equal(d.skills.perception, 4); assert.equal(d.skills.arcana, 1);
  assert.equal(d.passivePerception, 14); assert.equal(d.initiative, 4);
  s.jackOfAllTrades = true;
  assert.equal(derive(s).skills.arcana, 2);
  assert.deepEqual(derive(s).hitDice, { d8: 5 });
});

test('5e: spell slots for full, half (2024: from level 1, rounded up) and pact casters', async () => {
  const { blankSheet, derive } = await rules();
  const slots = (classes) => { const s = blankSheet(); s.classes = classes; return derive(s); };
  assert.deepEqual(slots([{ name: 'Wizard', level: 1 }]).slotsMax.slice(0, 2), [2, 0]);
  assert.deepEqual(slots([{ name: 'Wizard', level: 5 }]).slotsMax.slice(0, 4), [4, 3, 2, 0]);
  assert.deepEqual(slots([{ name: 'Wizard', level: 20 }]).slotsMax, [4, 3, 3, 3, 3, 2, 2, 1, 1]);
  assert.deepEqual(slots([{ name: 'Paladin', level: 1 }]).slotsMax.slice(0, 2), [2, 0]);
  assert.deepEqual(slots([{ name: 'Ranger', level: 5 }]).slotsMax.slice(0, 3), [4, 2, 0]);
  // Multiclass: Paladin 3 (2, rounded up) + Sorcerer 3 = caster level 5.
  assert.deepEqual(slots([{ name: 'Paladin', level: 3 }, { name: 'Sorcerer', level: 3 }]).slotsMax.slice(0, 4), [4, 3, 2, 0]);
  assert.deepEqual(slots([{ name: 'Fighter', level: 5 }]).slotsMax, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const w = slots([{ name: 'Warlock', level: 5 }]);
  assert.deepEqual(w.pact, { count: 2, level: 3 }); assert.deepEqual(w.slotsMax[0], 0);
  assert.deepEqual(slots([{ name: 'Warlock', level: 1 }]).pact, { count: 1, level: 1 });
  assert.deepEqual(slots([{ name: 'Warlock', level: 11 }]).pact, { count: 3, level: 5 });
  assert.deepEqual(slots([{ name: 'Warlock', level: 17 }]).pact, { count: 4, level: 5 });
  const s = blankSheet(); s.classes = [{ name: 'Cleric', level: 5 }]; s.abilities.wis = 16;
  const dc = derive(s);
  assert.equal(dc.spellAbility, 'wis'); assert.equal(dc.spellDC, 14); assert.equal(dc.spellAttack, 6);
});

test('5e: rolls built from the sheet, with Exhaustion and criticals', async () => {
  const { blankSheet, derive, d20Roll, attackBonus, damageRoll } = await rules();
  const s = blankSheet(); s.abilities.str = 16; s.classes = [{ name: 'Fighter', level: 1 }];
  let d = derive(s);
  assert.equal(d20Roll(5, d), '1d20+5'); assert.equal(d20Roll(0, d), '1d20');
  assert.equal(d20Roll(-1, d, 'adv'), '2d20kh1-1'); assert.equal(d20Roll(2, d, 'dis'), '2d20kl1+2');
  s.exhaustion = 2; d = derive(s);
  assert.equal(d20Roll(3, d), '1d20-1'); assert.equal(d.speed, 20);
  s.exhaustion = 0; d = derive(s);
  const sword = { ability: 'str', proficient: true, bonus: 1, damage: '1d8', damageAbility: true };
  assert.equal(attackBonus(sword, d), 6);
  assert.equal(damageRoll(sword, d), '1d8+3');
  assert.equal(damageRoll({ ...sword, damage: '2d6+1d4' }, d, true), '4d6+2d4+3');
  assert.equal(damageRoll({ ...sword, damage: 'd6' }, d, true), '2d6+3');
  assert.equal(damageRoll({ ...sword, damageAbility: false }, d), '1d8');
  assert.equal(damageRoll({ ...sword, damage: '' }, d), null);
});

test('5e: damage takes temporary hit points first; rests restore what 2024 says', async () => {
  const { blankSheet, applyHp, longRest, shortRest } = await rules();
  const s = blankSheet(); s.hp = { max: 20, current: 15, temp: 5 };
  applyHp(s, -7); assert.deepEqual(s.hp, { max: 20, current: 13, temp: 0 });
  applyHp(s, -50); assert.equal(s.hp.current, 0);
  s.deathSaves = { successes: 1, failures: 2 };
  applyHp(s, 30); assert.equal(s.hp.current, 20); assert.deepEqual(s.deathSaves, { successes: 0, failures: 0 });
  s.hp.current = 3; s.hitDiceUsed = { d10: 2 }; s.exhaustion = 2;
  s.spellcasting = { slotsUsed: { 1: 2 }, pactUsed: 1 };
  s.resources = [{ name: 'Action Surge', current: 0, max: 1, reset: 'short' }, { name: 'Lay on Hands', current: 0, max: 5, reset: 'long' }, { name: 'Wish', current: 0, max: 1, reset: 'none' }];
  shortRest(s);
  assert.equal(s.spellcasting.pactUsed, 0); assert.equal(s.spellcasting.slotsUsed[1], 2);
  assert.deepEqual(s.resources.map(r => r.current), [1, 0, 0]);
  longRest(s);
  assert.equal(s.hp.current, 20); assert.deepEqual(s.hitDiceUsed, {}); assert.equal(s.exhaustion, 1);
  assert.deepEqual(s.spellcasting.slotsUsed, {}); assert.deepEqual(s.resources.map(r => r.current), [1, 5, 0]);
});

test('generic: {field} dice take whole numbers from fields, nothing else', async () => {
  const { fillRoll } = await generic();
  const sheet = { fields: [{ label: 'Agility', value: '3' }, { label: 'Wits', value: '-2' }, { label: 'Name', value: 'Bob' }], resources: [{ name: 'Edge', current: 2 }] };
  assert.deepEqual(fillRoll('1d20+{Agility}', sheet), { expression: '1d20+3' });
  assert.deepEqual(fillRoll('1d20+{ wits }', sheet), { expression: '1d20-2' });
  assert.deepEqual(fillRoll('{Edge}d6', sheet), { expression: '2d6' });
  assert.deepEqual(fillRoll('1d20-{Wits}', sheet), { expression: '1d20+2' });
  assert.ok(fillRoll('1d20+{Name}', sheet).error);
  assert.ok(fillRoll('1d20+{Luck}', sheet).error);
  assert.ok(fillRoll('1d20{Agility}', sheet).error);
});

// ---------------------------------------------------------------- v2.160.0

const encounter = () => import('../client/src/ttrpg/encounter.js');
const monster = () => import('../client/src/ttrpg/monster.js');

test('encounters: turns, rounds, skipping the fallen, going back', async () => {
  const { blankEncounter, combatant, nextTurn, previousTurn } = await encounter();
  const e = blankEncounter('Ambush', 'doc-gm');
  const [a, b, c] = ['Vex', 'Goblin', 'Zoe'].map((name, i) => combatant({ name, kind: i === 1 ? 'monster' : 'pc' }));
  e.combatants = [a, b, c];
  nextTurn(e); assert.equal(e.round, 1); assert.equal(e.turn, a.id);
  nextTurn(e); assert.equal(e.turn, b.id);
  nextTurn(e); assert.equal(e.turn, c.id);
  nextTurn(e); assert.equal(e.round, 2); assert.equal(e.turn, a.id);
  // A downed monster loses its turn; a downed PC keeps it (death saves).
  b.status = 'down'; c.status = 'down';
  nextTurn(e); assert.equal(e.turn, c.id);
  nextTurn(e); assert.equal(e.round, 3); assert.equal(e.turn, a.id);
  previousTurn(e); assert.equal(e.round, 2); assert.equal(e.turn, c.id);
  previousTurn(e); assert.equal(e.turn, a.id); assert.equal(e.round, 2);
  previousTurn(e); previousTurn(e); assert.equal(e.round, 1); assert.equal(e.turn, a.id);
  // The one whose turn it was removed: the next in line goes.
  e.combatants = [b, c]; b.status = null; e.turn = a.id;
  nextTurn(e); assert.equal(e.turn, b.id);
});

test('encounters: sorting, Bloodied, and initiative only from its owner\'s first roll', async () => {
  const { combatant, sortByInitiative, statusFromHp, applyInitiativeRolls, initiativeRef } = await encounter();
  const list = [
    combatant({ name: 'slow', initBonus: 0 }), combatant({ name: 'tie-low', initBonus: 1 }),
    combatant({ name: 'none' }), combatant({ name: 'tie-high', initBonus: 3 }), combatant({ name: 'fast' }),
  ];
  [5, 12, null, 12, 20].forEach((v, i) => { list[i].initiative = v; });
  assert.deepEqual(sortByInitiative(list).map(c => c.name), ['fast', 'tie-high', 'tie-low', 'slow', 'none']);
  assert.deepEqual([[10, 10], [6, 10], [5, 10], [1, 10], [0, 10], [5, 0]].map(([h, m]) => statusFromHp(h, m)), [null, null, 'bloodied', 'bloodied', 'down', null]);

  const vex = combatant({ name: 'Vex', kind: 'pc', ownerId: 'ann' });
  const zoe = combatant({ name: 'Zoe', kind: 'pc', ownerId: 'bob' });
  const gob = combatant({ name: 'Goblin', kind: 'monster' });
  const e = { combatants: [vex, zoe, gob] };
  const rolls = [
    { ref: initiativeRef('E', vex.id), rollerId: 'ann', total: 3, createdAt: '2026-01-01T00:00:02Z' },
    { ref: initiativeRef('E', vex.id), rollerId: 'ann', total: 19, createdAt: '2026-01-01T00:00:05Z' }, // a re-roll
    { ref: initiativeRef('E', zoe.id), rollerId: 'ann', total: 20, createdAt: '2026-01-01T00:00:01Z' }, // not hers
    { ref: initiativeRef('OTHER', zoe.id), rollerId: 'bob', total: 18, createdAt: '2026-01-01T00:00:01Z' },
    { ref: initiativeRef('E', gob.id), rollerId: 'bob', total: 20, createdAt: '2026-01-01T00:00:01Z' }, // no owner
    { ref: initiativeRef('E', zoe.id), rollerId: 'bob', hidden: true, createdAt: '2026-01-01T00:00:00Z' },
  ];
  assert.equal(applyInitiativeRolls(e, rolls, 'E'), 1);
  assert.equal(vex.initiative, 3); assert.equal(zoe.initiative, null); assert.equal(gob.initiative, null);
});

test('stat blocks: average hit points from hit dice', async () => {
  const { averageOf, initiativeBonus, blankMonster } = await monster();
  assert.equal(averageOf('2d8+2'), 11); assert.equal(averageOf('3d6'), 10); assert.equal(averageOf('d12-1'), 5);
  assert.equal(averageOf('10d10+30'), 85); assert.equal(averageOf('1d4-5'), 1);
  assert.equal(averageOf(''), null); assert.equal(averageOf('lots'), null); assert.equal(averageOf('7'), null);
  const m = blankMonster('Wolf'); m.abilities.dex = 15;
  assert.equal(initiativeBonus(m), 2);
});

test('5e 2014: half casters from level 2, rounded down multiclassed; Exhaustion and long rests by 2014', async () => {
  const { blankSheet, derive, d20Roll, longRest, isDnd5e } = await rules();
  assert.ok(isDnd5e('dnd5e-2014')); assert.ok(!isDnd5e('generic'));
  const s14 = (classes) => { const s = blankSheet('', 'dnd5e-2014'); s.classes = classes; return s; };
  assert.equal(blankSheet('', 'dnd5e-2014').system, 'dnd5e-2014');
  assert.equal(blankSheet('', 'pathfinder').system, 'dnd5e-2024');
  assert.deepEqual(derive(s14([{ name: 'Paladin', level: 1 }])).slotsMax.slice(0, 2), [0, 0]);
  assert.deepEqual(derive(s14([{ name: 'Paladin', level: 2 }])).slotsMax.slice(0, 2), [2, 0]);
  assert.deepEqual(derive(s14([{ name: 'Ranger', level: 5 }])).slotsMax.slice(0, 3), [4, 2, 0]);
  // Multiclass 2014: Paladin 3 counts as 1 (rounded down) + Sorcerer 3 = caster level 4.
  assert.deepEqual(derive(s14([{ name: 'Paladin', level: 3 }, { name: 'Sorcerer', level: 3 }])).slotsMax.slice(0, 3), [4, 3, 0]);
  assert.deepEqual(derive(s14([{ name: 'Wizard', level: 5 }])).slotsMax.slice(0, 4), [4, 3, 2, 0]);

  const s = s14([{ name: 'Fighter', level: 6 }]); s.speed = 30; s.exhaustion = 2;
  const d = derive(s);
  assert.equal(d.d20Penalty, 0); assert.equal(d20Roll(5, d), '1d20+5'); assert.equal(d.speed, 15);
  assert.deepEqual(d.exhaustionEffects, ['Disadvantage on ability checks', 'Speed halved']);
  s.exhaustion = 5; assert.equal(derive(s).speed, 0);
  // Long rest, 2014: half the total Hit Dice back (6 d10 → 3).
  s.exhaustion = 1; s.hitDiceUsed = { d10: 5 }; s.hp = { max: 50, current: 4, temp: 0 };
  longRest(s);
  assert.deepEqual(s.hitDiceUsed, { d10: 2 }); assert.equal(s.hp.current, 50); assert.equal(s.exhaustion, 0);
  const one = s14([{ name: 'Wizard', level: 1 }]); one.hitDiceUsed = { d6: 1 }; longRest(one);
  assert.deepEqual(one.hitDiceUsed, { d6: 0 });
});

test('generic: the FASERIP starting layout', async () => {
  const { blankGenericSheet, GENERIC_PRESETS, fillRoll } = await generic();
  const s = blankGenericSheet('Captain Test', 'faserip');
  assert.equal(s.name, 'Captain Test'); assert.equal(s.system, 'generic');
  assert.deepEqual(s.fields.slice(0, 7).map(f => f.label[0]).join(''), 'FASERIP');
  assert.deepEqual(s.resources.map(r => r.name), ['Health', 'Karma']);
  assert.deepEqual(fillRoll(s.rolls[0].expression, s), { expression: '1d100' });
  assert.equal(blankGenericSheet('x', 'nope').fields[0].label, 'Level');
  assert.ok(GENERIC_PRESETS.blank && GENERIC_PRESETS.faserip.label);
});

// ---------------------------------------------------------------- v2.165.0

test('armor class: equipped armour, Dex caps, shields, Unarmored Defense, set by hand', async () => {
  const { blankSheet, derive, parseArmor } = await rules();
  assert.deepEqual(parseArmor('14 + Dex (max 2)'), { base: 14, dex: true, max: 2 });
  assert.deepEqual(parseArmor('11 + dex'), { base: 11, dex: true, max: null });
  assert.deepEqual(parseArmor('16'), { base: 16, dex: false, max: null });
  assert.deepEqual(parseArmor('+2'), { bonus: 2 });
  assert.equal(parseArmor('heavy'), null);

  const s = blankSheet('Ac', 'dnd5e-2024'); s.abilities.dex = 16; s.abilities.con = 14; s.abilities.wis = 16;
  assert.equal(derive(s).armorClass.value, 13, 'unarmoured 10 + Dex');
  s.inventory = [
    { name: 'Scale Mail', ac: '14 + Dex (max 2)', equipped: false },
    { name: 'Plate Armor', ac: '18', equipped: false },
    { name: 'Shield', ac: '+2', equipped: false },
  ];
  assert.equal(derive(s).armorClass.value, 13, 'carried, not worn');
  s.inventory[0].equipped = true;
  assert.equal(derive(s).armorClass.value, 16, 'Dex capped at 2');
  s.inventory[1].equipped = true;
  assert.equal(derive(s).armorClass.value, 18, 'the best armour worn counts');
  s.inventory[2].equipped = true; s.acBonus = 1;
  assert.equal(derive(s).armorClass.value, 21);
  assert.match(derive(s).armorClass.parts.join(' '), /Plate Armor 18.*Shield \+2.*Other \+1/);

  const barb = blankSheet('', 'dnd5e-2014'); barb.classes = [{ name: 'Barbarian', level: 1 }]; barb.abilities.dex = 14; barb.abilities.con = 16;
  assert.equal(derive(barb).armorClass.value, 15, 'Barbarian: 10 + Dex + Con');
  barb.inventory = [{ name: 'Shield', ac: '+2', equipped: true }];
  assert.equal(derive(barb).armorClass.value, 17, 'a Barbarian keeps it with a shield');
  const monk = blankSheet('', 'dnd5e-2024'); monk.classes = [{ name: 'Monk', level: 1 }]; monk.abilities.dex = 16; monk.abilities.wis = 14;
  assert.equal(derive(monk).armorClass.value, 15, 'Monk: 10 + Dex + Wis');
  monk.inventory = [{ name: 'Shield', ac: '+2', equipped: true }];
  assert.equal(derive(monk).armorClass.value, 15, 'a Monk loses it with a shield (13 + 2)');

  // Set by hand: kept, and a sheet from before with a typed AC stays as typed.
  s.acMode = 'manual'; s.ac = 12;
  assert.equal(derive(s).armorClass.value, 12); assert.equal(derive(s).armorClass.auto, 21);
  const old = blankSheet(); delete old.acMode; old.ac = 17;
  assert.equal(derive(old).armorClass.value, 17);
  delete old.acMode; old.ac = 10; old.abilities.dex = 14;
  assert.equal(derive(old).armorClass.value, 12, 'the blank 10 is worked out');
});

test('armour from the SRD carries its AC', async () => {
  const { itemEntries } = await import('../client/src/ttrpg/fill.js');
  const { blankSheet } = await rules();
  const eq = JSON.parse(require('node:fs').readFileSync(require('node:path').resolve(__dirname, '../client/src/srd/2024/equipment.json'), 'utf8'));
  const get = (n) => eq.find(x => x.name === n);
  assert.equal(itemEntries(get('Breastplate'), 1, blankSheet()).inventory.ac, '14 + Dex (max 2)');
  assert.equal(itemEntries(get('Shield'), 1, blankSheet()).inventory.ac, '+2');
  assert.equal(itemEntries(get('Longsword'), 1, blankSheet()).inventory.ac, undefined);
});

test('ability scores: rolled 4d6 drop lowest on the server, standard array, point buy', async () => {
  const { rollDice } = await import('../server/lib/dice.js');
  // The generator's maths, without React.
  const ROLL_EXPRESSION = Array(6).fill('4d6dl1').join('+');
  const faces = [1, 6, 6, 6, 2, 3, 4, 5, 1, 1, 1, 1, 6, 6, 6, 6, 3, 3, 3, 3, 2, 4, 6, 1];
  let i = 0;
  const r = rollDice(ROLL_EXPRESSION, () => faces[i++]);
  const scores = r.terms.filter(t => t.type === 'dice').map(t => t.subtotal);
  assert.deepEqual(scores, [18, 12, 3, 18, 9, 12]);
  for (let n = 0; n < 200; n++) {
    for (const v of rollDice(ROLL_EXPRESSION).terms.map(t => t.subtotal)) assert.ok(v >= 3 && v <= 18);
  }
  const POINT_COST = { 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9 };
  const cost = (s) => Object.values(s).reduce((n, v) => n + POINT_COST[v], 0);
  assert.equal(cost({ str: 15, dex: 15, con: 15, int: 8, wis: 8, cha: 8 }), 27);
  assert.equal(cost({ str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 }), 27, 'the standard array costs exactly 27');
  // The generator's own constants agree with these.
  const src = require('node:fs').readFileSync(require('node:path').resolve(__dirname, '../client/src/components/ttrpg/ScoreGenerator.jsx'), 'utf8');
  assert.match(src, /STANDARD_ARRAY = \[15, 14, 13, 12, 10, 8\]/);
  assert.match(src, /POINT_COST = \{ 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9 \}/);
  assert.match(src, /ROLL_EXPRESSION = Array\(6\)\.fill\('4d6dl1'\)/);
});

test('maps: squares, snapping, 5e distance, fog painting and what players see', async () => {
  const m = await import('../client/src/ttrpg/map.js');
  const grid = { size: 50, offsetX: 10, offsetY: -5 };
  assert.deepEqual(m.cellAt(10, -5, grid), { x: 0, y: 0 });
  assert.deepEqual(m.cellAt(59, 44, grid), { x: 0, y: 0 });
  assert.deepEqual(m.cellAt(60, 45, grid), { x: 1, y: 1 });
  assert.deepEqual(m.cellAt(9, -6, grid), { x: -1, y: -1 });
  assert.deepEqual(m.cellOrigin(2, 3, grid), { x: 110, y: 145 });
  // A 2x2 token dropped with its centre at a square corner covers the four around it.
  assert.deepEqual(m.snapToken(110, 145, 2, grid), { x: 1, y: 2 });
  assert.deepEqual(m.snapToken(135, 170, 1, grid), { x: 2, y: 3 });
  assert.equal(m.squaresBetween({ x: 0, y: 0 }, { x: 3, y: 2 }), 3, 'a diagonal is one square');
  const map = { image: { width: 1000, height: 500 }, grid: { size: 100, offsetX: 0, offsetY: 0 }, fog: { enabled: true, revealed: [] } };
  assert.deepEqual(m.gridSize(map), { cols: 10, rows: 5 });
  map.fog.revealed = m.paintFog([], [{ x: 1, y: 1 }, { x: 2, y: 1 }, { x: 1, y: 1 }], true);
  assert.deepEqual(map.fog.revealed, ['1,1', '2,1']);
  assert.deepEqual(m.paintFog(map.fog.revealed, [{ x: 2, y: 1 }], false), ['1,1']);
  const goblin = { x: 5, y: 3, size: 1 };
  assert.equal(m.tokenVisibleToPlayer(goblin, map, 'ann', null), false, 'in the fog');
  assert.equal(m.tokenVisibleToPlayer({ x: 1, y: 1, size: 1 }, map, 'ann', null), true);
  assert.equal(m.tokenVisibleToPlayer({ x: 0, y: 0, size: 2 }, map, 'ann', null), true, 'part of it is in the open');
  assert.equal(m.tokenVisibleToPlayer(goblin, map, 'ann', 'ann'), true, 'your own token always');
  map.fog.enabled = false;
  assert.equal(m.tokenVisibleToPlayer(goblin, map, 'ann', null), true);
});

test('map tokens follow the encounter: whose turn, Bloodied and Down', async () => {
  const m = await import('../client/src/ttrpg/map.js');
  const enc = {
    active: true, round: 2, turn: 'c-gob',
    combatants: [
      { id: 'c-gob', name: 'Goblin 1', kind: 'monster', status: 'bloodied' },
      { id: 'c-kay', name: 'Kaylee', kind: 'pc', sheetId: 'sheet-k', status: null },
      { id: 'c-orc', name: 'Orc', kind: 'monster', status: 'down' },
    ],
  };
  assert.deepEqual(
    (({ turn, status }) => ({ turn, status }))(m.tokenStatus({ combatantId: 'c-gob' }, enc)),
    { turn: true, status: 'bloodied' });
  assert.equal(m.tokenStatus({ combatantId: 'c-orc' }, enc).status, 'down');
  // A character's token, by its sheet; the sheet's HP decides when it can be read.
  assert.equal(m.tokenStatus({ sheetId: 'sheet-k' }, enc).combatant.id, 'c-kay');
  assert.equal(m.tokenStatus({ sheetId: 'sheet-k' }, enc, { 'sheet-k': { hp: { current: 4, max: 10 } } }).status, 'bloodied');
  assert.equal(m.tokenStatus({ sheetId: 'sheet-k' }, enc, { 'sheet-k': { hp: { current: 0, max: 10 } } }).status, 'down');
  assert.equal(m.tokenStatus({ sheetId: 'sheet-k' }, enc, { 'sheet-k': { hp: { current: 8, max: 10 } } }).status, null);
  // Not in the encounter, or no encounter running, or not started: nothing.
  assert.deepEqual(m.tokenStatus({ combatantId: 'nobody' }, enc), { combatant: null, turn: false, status: null });
  assert.equal(m.tokenStatus({ combatantId: 'c-gob' }, { ...enc, active: false }).turn, false);
  assert.equal(m.tokenStatus({ combatantId: 'c-gob' }, { ...enc, round: 0 }).turn, false);
  // The map follows the running encounter touched last.
  const list = [
    { id: 'a', updatedAt: '2026-01-02', body: { active: false } },
    { id: 'b', updatedAt: '2026-01-01', body: { active: true } },
    { id: 'c', updatedAt: '2026-01-03', body: { active: true } },
  ];
  assert.equal(m.currentEncounter(list).id, 'c');
  assert.equal(m.currentEncounter([list[0]]), null);
});

test('the order of attack on the map: places, now and next, the fallen skipped (v2.171.0)', async () => {
  const m = await import('../client/src/ttrpg/map.js');
  const enc = {
    active: true, round: 2, turn: 'c-gob',
    combatants: [
      { id: 'c-kay', name: 'Kaylee', kind: 'pc', sheetId: 'sheet-k', initiative: 19 },
      { id: 'c-gob', name: 'Goblin', kind: 'monster', initiative: 15, status: 'bloodied' },
      { id: 'c-orc', name: 'Orc', kind: 'monster', initiative: 12, status: 'down' },
      { id: 'c-zoe', name: 'Zoe', kind: 'pc', initiative: 8 },
    ],
  };
  const o = m.turnOrder(enc, { 'sheet-k': { hp: { current: 0, max: 10 } } });
  assert.deepEqual(o.map(x => [x.combatant.id, x.place, x.now, x.next]), [
    ['c-kay', 1, false, false], ['c-gob', 2, true, false], ['c-orc', null, false, false], ['c-zoe', 3, false, true],
  ]);
  // A character's state comes from their sheet when it can be read (Kaylee is at 0 HP), a monster's from the encounter.
  assert.deepEqual(o.map(x => x.status), ['down', 'bloodied', 'down', null]);
  // Wrapping round to the top; a fallen character still takes a turn (death saves).
  enc.turn = 'c-zoe';
  assert.equal(m.turnOrder(enc).find(x => x.next).combatant.id, 'c-kay');
  // Before round 1: the order, but nobody's turn yet.
  assert.ok(m.turnOrder({ ...enc, round: 0, turn: null }).every(x => !x.now && !x.next));
  // Only one left standing: nobody is next.
  assert.ok(!m.turnOrder({ active: true, round: 1, turn: 'a', combatants: [{ id: 'a', kind: 'pc' }, { id: 'b', kind: 'monster', status: 'down' }] }).some(x => x.next));
  // No running encounter, no order.
  assert.deepEqual(m.turnOrder({ ...enc, active: false }), []);
  assert.deepEqual(m.turnOrder(null), []);
});

test('targeting: refs, hit or miss against AC, naturals, and who attacked (v2.172.0)', async () => {
  const e = await import('../client/src/ttrpg/encounter.js');
  const enc = 'doc-0b0e8c1e-8a3c-4f53-9a51-3f1e2a7c9d10';
  const ref = e.targetRef('attack', enc, 'a1b2c3d4');
  assert.equal(ref, `hit:${enc}:a1b2c3d4`);
  assert.ok(ref.length <= 100 && /^[A-Za-z0-9:_-]+$/.test(ref), 'fits the server\'s ref rule');
  assert.deepEqual(e.parseTargetRef(ref, enc), { kind: 'attack', encounterId: enc, combatantId: 'a1b2c3d4', damageType: null });
  assert.equal(e.parseTargetRef(e.targetRef('damage', enc, 'x'), enc).kind, 'damage');
  assert.equal(e.parseTargetRef(ref, 'doc-other'), null);
  assert.equal(e.parseTargetRef(`enc:${enc}:a1b2c3d4`), null); // an initiative roll isn't a target
  assert.equal(e.parseTargetRef(null), null);

  assert.equal(e.attackOutcome({ total: 15 }, 15), 'hit');
  assert.equal(e.attackOutcome({ total: 14 }, 15), 'miss');
  assert.equal(e.attackOutcome({ total: 4, crit: 'success' }, 25), 'crit');
  assert.equal(e.attackOutcome({ total: 30, crit: 'failure' }, 10), 'fumble');
  assert.equal(e.attackOutcome({ total: 15 }, null), null);
  assert.equal(e.attackOutcome({ hidden: true, total: null }, 10), null);

  const encounter = { turn: 'gob', combatants: [
    { id: 'kay', ownerId: 'zoe' }, { id: 'kay2', ownerId: 'zoe' }, { id: 'gob', kind: 'monster' },
  ] };
  assert.equal(e.attackerOf({ rollerId: 'zoe' }, encounter).id, 'kay');
  assert.equal(e.attackerOf({ rollerId: 'zoe' }, { ...encounter, turn: 'kay2' }).id, 'kay2');
  assert.equal(e.attackerOf({ rollerId: 'mal' }, encounter, ['mal']).id, 'gob');
  assert.equal(e.attackerOf({ rollerId: 'bob' }, encounter, ['mal']), null);
});


test('initiative from anywhere, experience, loot, and tokens found by name (v2.173.0)', async () => {
  const e = await import('../client/src/ttrpg/encounter.js');
  const m = await import('../client/src/ttrpg/map.js');
  const r = await rules();
  // The roll a player makes from their sheet or the map counts for their unrolled place only.
  const enc = { active: true, combatants: [
    { id: 'k', ownerId: 'zoe', sheetId: 's1', initiative: 12 },
    { id: 'k2', ownerId: 'zoe', sheetId: 's2', initiative: null },
    { id: 'g', kind: 'monster', initiative: null },
  ] };
  assert.equal(e.unrolledFor(enc, 'zoe').id, 'k2');
  assert.equal(e.unrolledFor(enc, 'zoe', 's1'), null, 'a sheet already rolled');
  assert.equal(e.unrolledFor(enc, 'zoe', 's2').id, 'k2');
  assert.equal(e.unrolledFor({ ...enc, active: false }, 'zoe'), null, 'not in an ended encounter');
  assert.equal(e.unrolledFor(enc, 'mal'), null);
  assert.equal(e.initiativeExpression({ initBonus: 3 }, null), '1d20+3');
  assert.equal(e.initiativeExpression({ initBonus: -1 }, null), '1d20-1');
  const sheet = r.blankSheet('Kaylee'); sheet.abilities.dex = 16;
  assert.equal(e.initiativeExpression({ initBonus: 0 }, sheet), '1d20+3', 'from the sheet');

  // Experience.
  assert.equal(e.xpForCr('1/4'), 50); assert.equal(e.xpForCr(0.5), 100); assert.equal(e.xpForCr('5'), 1800); assert.equal(e.xpForCr('?'), 0);
  assert.equal(e.levelForXp(0), 1); assert.equal(e.levelForXp(299), 1); assert.equal(e.levelForXp(300), 2); assert.equal(e.levelForXp(400000), 20);
  const blocks = { bat: { cr: '0' }, gob: { cr: '1/4' } };
  const xp = e.encounterXp(
    { combatants: [{ id: 1, kind: 'monster', monsterId: 'gob', status: 'down', name: 'G1' }, { id: 2, kind: 'monster', monsterId: 'gob', status: 'bloodied' }, { id: 3, kind: 'pc', status: 'down' }] },
    { hidden: [{ id: 4, kind: 'monster', monsterId: 'bat', status: 'down', name: 'Bat' }] },
    (id) => blocks[id]);
  assert.equal(xp.total, 60, 'the Down monsters, hidden ones too; not a Down character');
  assert.equal(e.xpShare(60, 4), 15); assert.equal(e.xpShare(50, 3), 16); assert.equal(e.xpShare(50, 0), 0);
  assert.equal(r.blankSheet('x').xp, 0);

  // Loot: taking leaves the rest, records who, and can't take what's gone.
  const pile = e.blankLoot({ encounterId: 'enc', combatantId: 'g', name: 'Goblin' });
  const arrows = e.lootItem({ name: 'Arrow', qty: 20 }); const gold = e.lootItem({ coin: 'gp', qty: 9 });
  pile.items.push(arrows, gold);
  const got = e.takeFromLoot(pile, arrows.id, 5, { by: 'zoe', character: 'Kaylee' });
  assert.deepEqual([got.name, got.qty], ['Arrow', 5]);
  assert.equal(pile.items.find(x => x.id === arrows.id).qty, 15);
  assert.equal(e.takeFromLoot(pile, arrows.id, 99, {}).qty, 15, 'no more than there is');
  assert.equal(e.takeFromLoot(pile, arrows.id, 1, {}), null, 'gone');
  assert.equal(pile.taken.length, 2); assert.equal(pile.taken[0].character, 'Kaylee');
  const s = r.blankSheet('Kaylee');
  e.addToSheet(s, e.takeFromLoot(pile, gold.id, 9, {}));
  assert.equal(s.currency.gp, 9);
  e.addToSheet(s, { name: 'Arrow', qty: 5 }); e.addToSheet(s, { name: 'arrow', qty: 2 });
  assert.equal(s.inventory.length, 1); assert.equal(s.inventory[0].qty, 7, 'the same thing stacks');
  assert.equal(e.lootItem({ coin: 'zz', name: 'x', qty: -3 }).coin, null);
  assert.equal(e.lootItem({ name: 'x', qty: -3 }).qty, 1);

  // A token put down by hand is the one combatant with its name.
  const running = { active: true, round: 1, turn: 'b', combatants: [{ id: 'b', name: 'Bat', kind: 'monster' }, { id: 'w1', name: 'Wolf' }, { id: 'w2', name: 'wolf' }] };
  assert.equal(m.tokenStatus({ name: 'bat ' }, running).combatant.id, 'b');
  assert.equal(m.tokenStatus({ name: 'Wolf' }, running).combatant, null, 'two of a name: neither');
  assert.equal(m.tokenStatus({ name: 'Bat', combatantId: 'gone' }, running).combatant.id, 'b', 'from an earlier encounter: by name');
  assert.equal(m.tokenStatus({ name: 'Bat', combatantId: 'w1' }, running).combatant.id, 'w1', 'a live link wins');
  assert.equal(m.tokenStatus({ name: 'Bat', sheetId: 's9' }, running).combatant, null, 'a character\'s token goes by its sheet');
});

test('bringing everyone to a map: the newest fresh summons on a shown map, and the GM\'s view fitted (v2.174.0)', async () => {
  const m = await import('../client/src/ttrpg/map.js');
  const now = Date.parse('2026-11-30T20:00:00Z');
  const at = (minutesAgo) => new Date(now - minutesAgo * 60000).toISOString();
  const map = (id, audience, summon) => ({ id, audience, body: { name: id, summon } });
  assert.equal(m.latestSummon([], now), null);
  assert.equal(m.latestSummon([map('a', 'table', null)], now), null, 'never summoned');
  const got = m.latestSummon([map('a', 'table', { at: at(30), by: 'mal' }), map('b', 'table', { at: at(5), by: 'mal', view: { cx: 1, cy: 2, w: 3, h: 4 } })], now);
  assert.equal(got.mapId, 'b'); assert.deepEqual(got.summon.view, { cx: 1, cy: 2, w: 3, h: 4 });
  assert.equal(m.latestSummon([map('a', 'gm', { at: at(1), by: 'mal' })], now), null, 'a hidden map brings nobody');
  assert.equal(m.latestSummon([map('a', 'table', { at: at(4 * 60), by: 'mal' })], now), null, 'too old');
  assert.equal(m.latestSummon([map('a', 'table', { at: at(-60), by: 'mal' })], now), null, 'from the future');
  assert.equal(m.latestSummon([{ id: 'x', audience: 'table', body: null }], now), null, 'locked');
  // The GM saw a 400×300 area centred on (500, 400); a 390×300 phone shows all of it.
  const v = m.viewForArea({ cx: 500, cy: 400, w: 400, h: 300 }, 390, 300);
  assert.ok(Math.abs(v.z - 0.975) < 1e-9);
  assert.ok(Math.abs(v.x + 500 * v.z - 195) < 1e-9 && Math.abs(v.y + 400 * v.z - 150) < 1e-9, 'centred');
  assert.ok(400 * v.z <= 390 && 300 * v.z <= 300, 'all of it shows');
  // A GM's whole wide view on a phone: no smaller than the phone's own fit of the picture.
  assert.equal(m.viewForArea({ cx: 700, cy: 500, w: 2000, h: 1000 }, 390, 600, 390 / 1400).z, 390 / 1400);
});

test('a stat block action\'s damage: from its Damage field or from its text, with the usual amount (v2.175.0)', async () => {
  const { actionDamage: full } = await import('../client/src/ttrpg/monster.js');
  const actionDamage = (a) => { const { type: _t, ...rest } = full(a); return rest; }; // the type has its own test (v2.178.0)
  assert.deepEqual(actionDamage({ damage: '1d6+1' }), { dice: '1d6+1', average: 4 });
  assert.deepEqual(actionDamage({ text: 'Melee Attack Roll: +4, reach 5 ft. Hit: 5 (1d6 + 2) Slashing damage.' }), { dice: '1d6+2', average: 5 });
  assert.deepEqual(actionDamage({ text: 'Hit: 1 Piercing damage.' }), { dice: null, average: 1 }, 'a fixed amount, nothing to roll');
  assert.deepEqual(actionDamage({ text: 'Hit: 7 (1d10 + 2) Piercing damage plus 3 (1d6) Poison damage.' }), { dice: '1d10+2+1d6', average: 10 }, 'a second damage that always applies is added (v2.176.0)');
  assert.deepEqual(actionDamage({ damage: '2d6+3', text: 'Hit: 10 (2d6 + 3)' }), { dice: '2d6+3', average: 10 });
  assert.deepEqual(actionDamage({ text: 'The dragon roars.' }), { dice: null, average: null });
  assert.deepEqual(actionDamage({ damage: 'lots', text: 'Hit: 4 (1d4 + 2)' }), { dice: '1d4+2', average: 4 }, 'a Damage field that isn\'t dice falls back to the text');
});

test('SRD damage: conditional extras, alternatives, saves and flat amounts (v2.176.0)', async () => {
  const { actionDamage: full, srdCopy } = await import('../client/src/ttrpg/monster.js');
  const actionDamage = (a) => { const { type: _t, ...rest } = full(a); return rest; };
  // The SRD data's Damage field adds the Advantage-only 1d4; the text says 5.
  const goblin = { attack: 4, damage: '1d6+2+1d4', text: 'Melee Attack Roll: +4, reach 5 ft. Hit: 5 (1d6 + 2) Slashing damage, plus 2 (1d4) Slashing damage if the attack roll had Advantage.' };
  assert.deepEqual(actionDamage(goblin), { dice: '1d6+2', average: 5 }, 'damage only on a condition is left out');
  assert.deepEqual(actionDamage({ damage: '1d6+1+2d6', text: 'Hit: 4 (1d6 + 1) bludgeoning damage plus 7 (2d6) acid damage, and if the target is wearing metal armor, its armor is corroded.' }),
    { dice: '1d6+1+2d6', average: 11 }, 'an "and if" clause after the damage does not make the damage conditional');
  assert.deepEqual(actionDamage({ text: 'Hit: 5 (1d6 + 2) slashing damage, or 6 (1d8 + 2) slashing damage if used with two hands.' }), { dice: '1d6+2', average: 5 }, 'an alternative is not added');
  assert.deepEqual(actionDamage({ text: 'Hit: 10 (2d6 + 3) piercing damage. The target must make a DC 11 save, taking 7 (2d6) poison damage on a failure.' }), { dice: '2d6+3', average: 10 }, 'a later save is not part of the hit');
  assert.deepEqual(actionDamage({ damage: '1+3d4', text: 'Hit: 1 piercing damage plus 7 (3d4) poison damage.' }), { dice: '3d4+1', average: 8 }, 'a flat first amount');
  assert.deepEqual(actionDamage({ text: 'Hit: The target must make a DC 15 Constitution saving throw, taking 45 (10d8) poison damage on a failed save.' }), { dice: null, average: null }, 'a save is not a hit\'s damage');
  assert.deepEqual(actionDamage({ damage: '3d8', text: 'Hit: 5 (1d6 + 2) Slashing damage.' }), { dice: '3d8', average: 13 }, 'the GM\'s own Damage field wins over text it no longer matches');

  const copy = srdCopy({ id: 'goblin', srd: '2014/goblin', name: 'Goblin', actions: [{ name: 'Scimitar', text: 'Hit: 5 (1d6 + 2)', attack: 4, damage: '1d6+2' }] });
  assert.equal(copy.id, undefined, 'the SRD id is not the document\'s');
  assert.equal(copy.srd, '2014/goblin', 'it remembers where it came from');
  assert.ok(copy.actions[0].id, 'actions get ids');
  assert.deepEqual(copy.traits, [], 'missing sections are empty lists');
});

test('saving throws: reading effects, bonuses and outcomes (v2.177.0)', async () => {
  const s = await import('../client/src/ttrpg/saves.js');
  assert.deepEqual(s.saveEffectOf('Dexterity Saving Throw: DC 18, each creature in a 60-foot-long, 5-footwide Line. Failure: 54 (12d8) Acid damage. Success: Half damage.'),
    { ability: 'dex', dc: 18, dice: '12d8', average: 54, onSave: 'half', damageType: 'acid' }, '2024 layout');
  assert.deepEqual(s.saveEffectOf('Each creature in that line must make a DC 18 Dexterity saving throw, taking 54 (12d8) acid damage on a failed save, or half as much damage on a successful one.'),
    { ability: 'dex', dc: 18, dice: '12d8', average: 54, onSave: 'half', damageType: 'acid' }, '2014 layout');
  assert.deepEqual(s.saveEffectOf('Each creature within 10 ft. of the dragon must succeed on a DC 19 Dexterity saving throw or take 13 (2d6 + 6) bludgeoning damage and be knocked prone.'),
    { ability: 'dex', dc: 19, dice: '2d6+6', average: 13, onSave: 'none', damageType: 'bludgeoning' }, 'damage only on a failure');
  assert.deepEqual(s.saveEffectOf('Wisdom Saving Throw: DC 16, one creature. Failure: The target has the Charmed condition.'),
    { ability: 'wis', dc: 16, dice: null, average: null, onSave: 'none', damageType: null }, 'a save with no damage');
  assert.equal(s.saveEffectOf('If the dragon fails a saving throw, it can choose to succeed instead.'), null, 'no DC, no effect');
  assert.equal(s.spellOnSave('A creature takes 8d6 Fire damage on a failed save or half as much damage on a successful one.'), 'half');
  assert.equal(s.spellOnSave('The target must succeed on a Dexterity saving throw or take 1d8 Radiant damage.'), 'none');

  assert.equal(s.monsterSaveBonus({ saves: 'DEX +5, WIS +3', abilities: { dex: 14 } }, 'dex'), 5, 'from the saves line');
  assert.equal(s.monsterSaveBonus({ saves: 'DEX +5', abilities: { con: 16 } }, 'con'), 3, 'else the ability modifier');
  assert.equal(s.monsterSaveBonus({}, 'str'), 0);

  const id = 'doc-11111111-2222-3333-4444-555555555555';
  assert.equal(s.effectSaveRef(id, 'abc12345'), `fx:${id}:abc12345`);
  assert.deepEqual(s.parseEffectRef(s.effectDamageRef(id)), { effectId: id, what: 'damage', combatantId: null });
  assert.deepEqual(s.parseEffectRef(s.effectSaveRef(id, 'abc12345')), { effectId: id, what: 'save', combatantId: 'abc12345' });
  assert.equal(s.parseEffectRef('hit:x:y'), null);

  const effect = s.cleanEffect({ encounterId: 'e1', name: 'Fireball', ability: 'dex', dc: 15, dice: '8d6', onSave: 'half', targets: ['p1', 'm1', 'm2', 'p1'] });
  assert.deepEqual(effect.targets, ['p1', 'm1', 'm2'], 'targets once each');
  const owners = { p1: 'zoe', m1: null, m2: null };
  const r = (over) => ({ id: Math.random().toString(36).slice(2), hidden: false, createdAt: '2026-12-01T00:00:0' + (over.t || 0) + 'Z', ...over });
  const rolls = [
    r({ ref: s.effectDamageRef(id), rollerId: 'mallory', total: 99, t: 0 }), // not the caster or a GM: doesn't count
    r({ ref: s.effectDamageRef(id), rollerId: 'kaylee', total: 28, t: 1 }),
    r({ ref: s.effectSaveRef(id, 'p1'), rollerId: 'kaylee', total: 20, t: 2 }), // not p1's owner: doesn't count
    r({ ref: s.effectSaveRef(id, 'p1'), rollerId: 'zoe', total: 15, t: 3 }),
    r({ ref: s.effectSaveRef(id, 'p1'), rollerId: 'zoe', total: 2, t: 4 }), // a re-roll: ignored
    r({ ref: s.effectSaveRef(id, 'm1'), rollerId: 'gm', total: 9, t: 5 }),
    r({ ref: s.effectSaveRef(id, 'm2'), rollerId: 'gm', total: null, hidden: true, t: 6 }),
  ];
  const out = s.effectOutcome(effect, rolls, { ownerOf: (c) => owners[c], gms: ['gm'], effectOwner: 'kaylee' });
  assert.deepEqual(out.damage.total, 28, 'the caster\'s roll');
  assert.deepEqual(out.targets.map(t => [t.id, t.save?.total ?? null, t.save?.passed ?? null, t.takes]),
    [['p1', 15, true, 14], ['m1', 9, false, 28], ['m2', null, null, null]], 'meeting the DC passes; half rounded down; unknown stays unknown');
  const none = s.effectOutcome({ ...effect, onSave: 'none' }, rolls, { ownerOf: (c) => owners[c], gms: ['gm'], effectOwner: 'kaylee' });
  assert.equal(none.targets[0].takes, 0, 'a pass takes nothing when a success does nothing');
  const noDamage = s.effectOutcome({ ...effect, dice: '' }, rolls, { ownerOf: (c) => owners[c], gms: ['gm'], effectOwner: 'kaylee' });
  assert.equal(noDamage.targets[1].takes, 0, 'an effect with no damage only tells who failed');
});

test('damage types and defenses: resistance, vulnerability, immunity (v2.178.0)', async () => {
  const d = await import('../client/src/ttrpg/damage.js');
  const { actionDamage } = await import('../client/src/ttrpg/monster.js');
  const e = await import('../client/src/ttrpg/encounter.js');
  assert.deepEqual(d.parseDefenses('Resistances: cold, bludgeoning, piercing, and slashing from nonmagical weapons that aren\'t silvered; Immunities: fire, poison; Condition immunities: Poisoned'),
    { resist: { cold: '', bludgeoning: 'nonmagical', piercing: 'nonmagical', slashing: 'nonmagical' }, vulnerable: {}, immune: { fire: '', poison: '' } }, '2014, with the nonmagical qualifier');
  assert.deepEqual(d.parseDefenses('Vulnerabilities: bludgeoning; Immunities: poison'), { resist: {}, vulnerable: { bludgeoning: '' }, immune: { poison: '' } });
  assert.deepEqual(d.parseDefenses('Condition immunities: Charmed'), { resist: {}, vulnerable: {}, immune: {} }, 'conditions aren\'t damage');
  const sheet = d.sheetDefenses({ defenses: { resist: ['Fire', 'nonsense'], immune: ['poison'] } });
  assert.deepEqual(sheet, { resist: { fire: '' }, vulnerable: {}, immune: { poison: '' } });

  const both = { resist: { fire: '' }, vulnerable: { fire: '' }, immune: {} };
  assert.equal(d.defenseFor(sheet, 'fire').rule, 'resist');
  assert.equal(d.defenseFor(sheet, 'POISON').rule, 'immune');
  assert.equal(d.defenseFor(sheet, 'cold').rule, null);
  assert.equal(d.defenseFor(sheet, null).rule, null, 'an unknown type changes nothing');
  assert.equal(d.defenseFor(both, 'fire').rule, 'both');
  assert.deepEqual([15, 15, 15, 15, 15].map((n, i) => d.applyRule(n, [null, 'resist', 'vulnerable', 'both', 'immune'][i])), [15, 7, 30, 14, 0], 'halved down; doubled; resistance first, then vulnerability; nothing');

  assert.equal(d.damageTypeOf('Slashing damage'), 'slashing');
  assert.equal(actionDamage({ text: 'Hit: 5 (1d6 + 2) Slashing damage.' }).type, 'slashing');
  assert.equal(actionDamage({ text: 'Hit: 7 (1d10 + 2) Piercing damage plus 3 (1d6) Poison damage.' }).type, 'piercing', 'the first type stands for the roll');
  assert.equal(actionDamage({ text: 'Hit: 1 piercing damage plus 7 (3d4) poison damage.' }).type, 'piercing');
  assert.equal(actionDamage({ damage: '1d8', damageType: 'Fire' }).type, 'fire', 'the action\'s own type');

  const enc = 'doc-11111111-2222-3333-4444-555555555555';
  const ref = e.targetRef('damage', enc, 'a1b2c3d4', 'fire');
  assert.equal(ref, `dmg:${enc}:a1b2c3d4:fire`);
  assert.deepEqual(e.parseTargetRef(ref, enc), { kind: 'damage', encounterId: enc, combatantId: 'a1b2c3d4', damageType: 'fire' });
  assert.equal(e.targetRef('attack', enc, 'a1b2c3d4', 'fire'), `hit:${enc}:a1b2c3d4`, 'an attack roll has no type');
  assert.equal(e.targetRef('damage', enc, 'a1b2c3d4', 'Fire; drop'), `dmg:${enc}:a1b2c3d4`, 'only a plain word travels');
});

test('saves (v2.179.0): the condition a failed save gives, read from the SRD', async () => {
  const s = await import('../client/src/ttrpg/saves.js');
  const spells14 = require('../client/src/srd/2014/spells.json');
  const spells24 = require('../client/src/srd/2024/spells.json');
  const byName = (list, n) => list.find(x => x.name === n);
  assert.equal(s.failCondition(byName(spells14, 'Hold Person').text), 'Paralyzed');
  assert.equal(s.failCondition(byName(spells24, 'Hold Person').text), 'Paralyzed');
  assert.equal(s.failCondition(byName(spells24, 'Web').text), 'Restrained');
  assert.equal(s.failCondition(byName(spells14, 'Fireball').text), '');
  // "can't benefit from the Invisible condition" is no condition given.
  assert.equal(s.failCondition(byName(spells24, 'Faerie Fire').text), '');
  assert.equal(s.failCondition('Strength Saving Throw: DC 15. Failure: 7 (2d6) Bludgeoning damage, and the target has the Prone condition. Success: Half damage.'), 'Prone');
  assert.equal(s.failCondition('The target must succeed on a DC 13 Constitution saving throw or be poisoned for 1 minute.'), 'Poisoned');
  assert.equal(s.failCondition('No save here, just the Poisoned condition.'), '');
  // Kept by cleanEffect only when it's a condition.
  assert.equal(s.cleanEffect({ condition: 'paralyzed' }).condition, 'Paralyzed');
  assert.equal(s.cleanEffect({ condition: 'Sleepy' }).condition, '');
  assert.equal(s.cleanEffect({ magical: 'yes' }).magical, false);
  assert.equal(s.cleanEffect({ magical: true }).magical, true);
});

test('saves (v2.179.0): advantage, disadvantage and automatic failure', async () => {
  const s = await import('../client/src/ttrpg/saves.js');
  const mr = { name: 'Magic Resistance', text: 'The lich has Advantage on saving throws against spells and other magical effects.' };
  const brave = { name: 'Brave', text: 'The knight has advantage on saving throws against being frightened.' };
  const dex = { ability: 'dex', magical: true, condition: '' };
  assert.deepEqual(s.saveMode(dex, { traits: [mr] }), { mode: 'adv', why: 'Magic Resistance' });
  assert.equal(s.saveMode({ ...dex, magical: false }, { traits: [mr] }).mode, 'normal');
  assert.equal(s.saveMode({ ability: 'wis', condition: 'Frightened' }, { traits: [brave] }).mode, 'adv');
  assert.equal(s.saveMode({ ability: 'wis', condition: 'Charmed' }, { traits: [brave] }).mode, 'normal');
  assert.deepEqual(s.saveMode({ ability: 'dex' }, { conditions: ['Restrained'] }), { mode: 'dis', why: 'Restrained' });
  assert.equal(s.saveMode({ ability: 'str' }, { conditions: ['Restrained'] }).mode, 'normal');
  assert.equal(s.saveMode({ ability: 'con' }, { exhaustion2014: 3 }).mode, 'dis');
  assert.equal(s.saveMode({ ability: 'con' }, { exhaustion2014: 2 }).mode, 'normal');
  // Both cancel out.
  assert.equal(s.saveMode(dex, { conditions: ['Restrained'], traits: [mr] }).mode, 'normal');
  assert.equal(s.saveDice(3, 'adv'), '2d20kh1+3');
  assert.equal(s.saveDice(-1, 'dis'), '2d20kl1-1');
  assert.equal(s.saveDice(0), '1d20');
  assert.equal(s.autoFailWhy(['Paralyzed'], 'dex'), 'Paralyzed');
  assert.equal(s.autoFailWhy(['Stunned'], 'str'), 'Stunned');
  assert.equal(s.autoFailWhy(['Paralyzed'], 'wis'), null);
  assert.equal(s.autoFailWhy(['Prone'], 'dex'), null);

  // An automatic failure needs no roll, and takes the full damage.
  const effect = { dc: 15, dice: '8d6', onSave: 'half', targets: ['a', 'b'] };
  const rolls = [
    { id: 'r1', ref: 'fx:doc-00000000-0000-4000-8000-000000000001:dmg', rollerId: 'gm', total: 28, createdAt: '1' },
    { id: 'r2', ref: 'fx:doc-00000000-0000-4000-8000-000000000001:b', rollerId: 'gm', total: 16, createdAt: '2' },
  ];
  const out = s.effectOutcome(effect, rolls, { gms: ['gm'], autoFail: (id) => (id === 'a' ? 'Paralyzed' : null) });
  assert.deepEqual(out.targets.map(t => [t.id, t.save.passed, t.save.auto || null, t.takes]), [['a', false, 'Paralyzed', 28], ['b', true, null, 14]]);
  // A save already rolled stands.
  const rolled = s.effectOutcome(effect, rolls, { gms: ['gm'], autoFail: () => 'Stunned' });
  assert.equal(rolled.targets[1].save.passed, true);
});

test('saves (v2.179.0): casting at a higher slot', async () => {
  const s = await import('../client/src/ttrpg/saves.js');
  const spells14 = require('../client/src/srd/2014/spells.json');
  const spells24 = require('../client/src/srd/2024/spells.json');
  const fb14 = spells14.find(x => x.name === 'Fireball'); const fb24 = spells24.find(x => x.name === 'Fireball');
  assert.equal(s.spellUpcast(fb14.higher), '1d6');
  assert.equal(s.spellUpcast(fb24.higher), '1d6');
  assert.equal(s.spellUpcast(spells14.find(x => x.name === 'Moonbeam').higher), '1d10'); // the SRD's "1dl0"
  assert.equal(s.spellUpcast(spells14.find(x => x.name === 'Shatter').higher), '1d8');
  assert.equal(s.spellUpcast(spells14.find(x => x.name === 'Magic Missile').higher), ''); // more darts, not more dice
  assert.equal(s.upcastDice('8d6', '1d6', 2), '10d6');
  assert.equal(s.upcastDice('8d6', '1d6', 0), '8d6');
  assert.equal(s.upcastDice('2d8+3', '1d6', 2), '2d8+3+2d6');
  assert.equal(s.upcastDice('3d8', 'nonsense', 2), '3d8');
});
