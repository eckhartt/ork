export const MOVES = [
  { id: 'groove', name: 'The warm-up', note: 'A nod. A bounce. We’re in.' },
  { id: 'shuffle', name: 'Dungeon shuffle', note: 'Surprisingly light on those boots.' },
  { id: 'stomp', name: 'Boss stomp', note: 'The floor had it coming.' },
  { id: 'pump', name: 'One more task', note: 'A small victory. A large fist.' },
  { id: 'headbang', name: 'Merge metal', note: 'The build is green.' },
  { id: 'step', name: 'Side quest', note: 'Two steps outside the backlog.' },
  { id: 'wave', name: 'Liquid ork', note: 'No bones. Only flow.' },
  { id: 'glow', name: 'Glow patrol', note: 'A legendary item, apparently.' },
  { id: 'heels', name: 'Steel-toe disco', note: 'Heavy armour. Fancy footwork.' },
  { id: 'reach', name: 'Hands to the ceiling', note: 'The ceiling is somebody else’s problem.' },
  { id: 'jump', name: 'Ship it', note: 'For the ones worth celebrating.' },
  { id: 'sway', name: 'After hours', note: 'Still here. Still vibing.' },
] as const;
export type DanceMove = (typeof MOVES)[number]['id'];
export type DanceMode = DanceMove | 'auto';
export const PALETTES = [
  { name: 'Acid meadow', primary: '#c4ff70', secondary: '#b8a0ff' },
  { name: 'Mana pool', primary: '#75eaff', secondary: '#f6a3d5' },
  { name: 'Ember club', primary: '#ffba75', secondary: '#d6b2ff' },
  { name: 'Pink potion', primary: '#ffa1d4', secondary: '#a8ffd1' },
] as const;

export type Pose = {
  x: number; y: number; lean: number; sx: number; sy: number;
  torso: number; head: number; headY: number;
  leftArm: number; rightArm: number;
  leftFoot: number; rightFoot: number;
  leftX: number; rightX: number; leftY: number; rightY: number;
};
export const REST: Pose = {
  x: 0, y: 0, lean: 0, sx: 1, sy: 1, torso: 0, head: 0, headY: 0,
  leftArm: 0, rightArm: 0, leftFoot: 0, rightFoot: 0,
  leftX: 0, rightX: 0, leftY: 0, rightY: 0,
};
const TAU = Math.PI * 2;

/** All frequencies close on eight beats, including the slower accents. */
export function samplePose(move: DanceMove, beat: number, energy = 1): Pose {
  const s = Math.sin(TAU * beat / 2), c = Math.cos(TAU * beat / 2);
  const quick = Math.sin(TAU * beat), slow = Math.sin(TAU * beat / 4);
  const lift = (v: number) => Math.max(0, v);
  const p: Pose = { ...REST, y: -3 * (1 - Math.cos(TAU * beat)), head: 3 * s, torso: 1.5 * s };
  switch (move) {
    case 'groove':
      Object.assign(p, { x: 5 * s, lean: 2 * s, leftArm: 8 + 8 * s, rightArm: -9 - 9 * c, headY: 2 * quick }); break;
    case 'shuffle':
      Object.assign(p, { x: 11 * s, y: -5 * Math.abs(s), lean: -3 * s, leftX: 12 * s, rightX: -12 * s, leftY: -11 * lift(c), rightY: -11 * lift(-c), leftFoot: 10 * s, rightFoot: -10 * s, leftArm: 13 * s, rightArm: 16 * s }); break;
    case 'stomp':
      Object.assign(p, { y: -8 * Math.abs(s), sy: 1 - .035 * Math.abs(c), sx: 1 + .025 * Math.abs(c), lean: 4 * s, leftY: -25 * lift(s), rightY: -25 * lift(-s), leftFoot: -9 * lift(s), rightFoot: 9 * lift(-s), leftArm: 16 + 10 * c, rightArm: -28 - 20 * c, head: -7 * Math.abs(c) }); break;
    case 'pump':
      Object.assign(p, { lean: -4 + 2 * s, rightArm: -90 - 34 * quick, leftArm: 14 + 9 * s, head: 5 * s, y: -5 * (1 - c) }); break;
    case 'headbang':
      Object.assign(p, { head: 19 * quick, headY: 5 * quick, torso: 5 * quick, leftArm: 24 + 14 * quick, rightArm: -40 - 19 * quick, y: -3 * (1 - Math.cos(TAU * beat)) }); break;
    case 'step':
      Object.assign(p, { x: 22 * slow, lean: -4 * slow, leftX: 12 * slow, rightX: 12 * slow, leftY: -13 * lift(s), rightY: -13 * lift(-s), leftFoot: -7 * s, rightFoot: 7 * s, leftArm: -12 * slow, rightArm: -23 + 20 * slow }); break;
    case 'wave':
      Object.assign(p, { x: 9 * slow, y: 4 * c, lean: 6 * slow, torso: 8 * s, head: -11 * Math.sin(TAU * beat / 2 - .7), leftArm: 28 + 30 * Math.sin(TAU * beat / 4 - .5), rightArm: -43 - 40 * Math.sin(TAU * beat / 4 + .5), sx: 1 + .018 * c, sy: 1 - .018 * c }); break;
    case 'glow':
      Object.assign(p, { leftArm: 45 + 40 * slow, rightArm: -12 - 12 * s, torso: -4 * slow, head: -6 * slow, x: 5 * slow, leftFoot: 6 * s }); break;
    case 'heels':
      Object.assign(p, { leftFoot: 19 * s, rightFoot: -19 * s, leftX: -7 * s, rightX: 7 * s, leftY: -7 * lift(s), rightY: -7 * lift(-s), lean: 3 * s, leftArm: 12 + 9 * c, rightArm: -22 - 12 * c }); break;
    case 'reach':
      Object.assign(p, { leftArm: 72 + 12 * s, rightArm: -133 + 12 * s, lean: 4 * slow, torso: 3 * slow, head: -7 + 4 * s, y: -7 * (1 - c) }); break;
    case 'jump': {
      const hop = Math.pow(lift(s), 1.3);
      Object.assign(p, { y: -38 * hop, sx: 1 - .025 * hop, sy: 1 + .025 * hop, leftArm: 25 + 45 * hop, rightArm: -25 - 95 * hop, leftFoot: -14 * hop, rightFoot: 16 * hop, leftY: -8 * hop, rightY: -8 * hop, head: -8 * hop }); break;
    }
    case 'sway':
      Object.assign(p, { x: 8 * slow, y: -2 * (1 - c), lean: 5 * slow, torso: -2 * slow, head: -7 * slow, leftArm: 8 + 5 * slow, rightArm: -12 - 8 * slow }); break;
  }
  const amount = Math.min(1.25, Math.max(0, energy));
  for (const key of Object.keys(p) as (keyof Pose)[]) p[key] = REST[key] + (p[key] - REST[key]) * amount;
  return p;
}
export function blendPose(a: Pose, b: Pose, t: number): Pose {
  const eased = Math.min(1, Math.max(0, t));
  const weight = eased * eased * (3 - 2 * eased);
  const result = { ...a };
  for (const key of Object.keys(result) as (keyof Pose)[]) result[key] = a[key] + (b[key] - a[key]) * weight;
  return result;
}
export function nextMove(current: DanceMove, random = Math.random): DanceMove {
  const choices = MOVES.filter(move => move.id !== current);
  return choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))]!.id;
}
export function poseTransforms(p: Pose): Record<string, string> {
  return {
    root: `translate(${p.x} ${p.y}) translate(323 595) rotate(${p.lean}) scale(${p.sx} ${p.sy}) translate(-323 -595)`,
    upper: `rotate(${p.torso} 323 480)`,
    head: `translate(0 ${p.headY}) rotate(${p.head} 321 375)`,
    'left-arm': `rotate(${p.leftArm} 253 414)`,
    'right-arm': `rotate(${p.rightArm} 402 397)`,
    'left-leg': `translate(${p.leftX} ${p.leftY}) rotate(${p.leftFoot} 286 519)`,
    'right-leg': `translate(${p.rightX} ${p.rightY}) rotate(${p.rightFoot} 380 519)`,
    shadow: `translate(${p.x * .5} 0) translate(323 602) scale(${1 + p.y / 170} 1) translate(-323 -602)`,
  };
}
