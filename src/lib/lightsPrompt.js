// Prompts for Christmas-lights mockups. Used by Hub's server (api/lights-mockup.js)
// and by the ChatGPT buttons on the Mockup panel.

const DESIGNS = {
  warm: 'warm white C9 LED bulbs — a clean, bright warm white like real-world C9 warm white, not too yellow',
  cool: 'cool white C9 LED bulbs — crisp, bright cool white with a slight blue tint',
  multi: 'classic multicolor C9 LED bulbs in a strict repeating order — red, green, blue, yellow, orange, then red again — never two of the same color next to each other',
  redwhite: 'C9 LED bulbs strictly alternating one red, one pure white (red, white, red, white…) — exactly 1-to-1, never two whites or two reds next to each other',
  redgreen: 'C9 LED bulbs strictly alternating one red, one green (red, green, red, green…) — exactly 1-to-1, never two of the same color next to each other',
  icicle: 'warm white LED icicle lights — short and long drops in a neat, even repeating pattern hanging straight down from the gutter/eave line (no C9 bulbs)',
};

export const NIGHT_PROMPT = `Edit this photo into a photorealistic dusk/nighttime exterior photograph of the same house.

Keep the house, rooflines, landscaping, vehicles, camera angle and composition exactly the same. Do not add, remove or change any architectural elements, landscaping or objects. Do NOT add any Christmas lights or decorations of any kind. Remove any on-screen overlays or text boxes (like a map or Street View label) by filling in the scene naturally.

Deep blue evening sky, natural low-light exposure, accurate shadows. Do NOT turn on or add any lights: no porch, garage, wall, lamp post or landscape lights, and no glowing windows. Every fixture stays off, exactly as in the original photo. It must look like a real photo taken at dusk.`;

export function buildPrompt(design, custom) {
  const lights = custom?.trim() ? `C9 LED bulbs in this color pattern: ${custom.trim()}` : (DESIGNS[design] || DESIGNS.warm);
  return `Edit this photo into a photorealistic nighttime exterior image of a professional Christmas light installation.

The bright magenta lines painted on the photo are installation guides. Install ${lights} exactly along every magenta line, following each line's full length and every corner, with bulbs evenly spaced about 12 inches apart, every bulb facing the same way — straight out from the house toward the street, all uniform, none tilted, sideways or crooked — so the glow shines back onto the house. Put lights ONLY where a magenta line is. Any roofline, gutter, eave, ridge, window, tree or bush without a magenta line on it must have zero lights — count the magenta lines and light exactly those, nothing more. Then remove every trace of the magenta lines; none of the magenta may remain in the final image.

Keep the house, rooflines, landscaping, vehicles, camera angle and composition exactly the same. Do not add, remove or change any architectural elements, landscaping or objects. Remove any on-screen overlays or text boxes (like a map or Street View label) by filling in the scene naturally.

Make it a realistic dusk/night scene: deep blue sky, natural exposure, accurate shadows, and the lights casting a soft glow on the house and the ground right around it. Do not turn on any other lights: porch, garage, wall and landscape fixtures stay off and windows stay dark, so the only lights are the ones on the magenta lines.

The result must look like a real photograph of a professional holiday lighting installation, suitable for a customer mockup.`;
}

// "After" for the before/after slider: ChatGPT edits the NIGHT photo (the Before) so both line up exactly.
export const AFTER_DESIGNS = [
  ['warm', 'Warm white'], ['cool', 'Cool white'], ['multi', 'Multicolor'], ['redwhite', 'Red & white'], ['redgreen', 'Red & green'], ['icicle', 'Icicles (warm white)'],
];
export function buildAfterPrompt(design, guides = false) {
  return `I'm attaching the nighttime photo of this house${guides ? ' and a lines photo where every roofline that gets lights is traced in bright magenta' : ''}. Edit the NIGHTTIME photo only: add a professional Christmas light installation and change nothing else.

Install ${DESIGNS[design] || DESIGNS.warm} ${guides ? 'exactly along the magenta lines from the lines photo and nowhere else (leave every roofline without a magenta line dark; no magenta in the result)' : 'along all visible gutter lines, eaves, and gable edges'}, ${design === 'icicle' ? 'drops evenly spaced and hanging straight, all the same pattern the whole way across.' : 'bulbs evenly spaced about 12 inches apart, every bulb facing straight out toward the street, all uniform, none tilted or crooked.'} Keep all ridge caps bare.${design === 'warm' || design === 'icicle' ? ' Clean, bright warm white — not too yellow.' : ' Keep the color pattern perfectly regular — never break the order.'}

This is the "after" half of a before/after slider, so it must line up pixel-for-pixel with the nighttime photo: same framing, same sky, same exposure, same house, landscaping, cars and shadows. Only add the lights and their soft glow on the house and ground right around them. No lights on trees, bushes or cars. No text or labels. Use your image generator, not code.`;
}

const lightsFor = (design, custom) => (custom?.trim() ? `C9 LED bulbs in this color pattern: ${custom.trim()}` : (DESIGNS[design] || DESIGNS.warm));

// Prompt for Jude's own ChatGPT: drag in every side's clean + lines photo and
// this prompt, send once, and it makes one image per side in a single reply.
//   sides: [{ n: 1, done: false, lines: 4 }, ...]
export function buildChatPrompt(design, custom, sides) {
  if (sides.length && sides.every((s) => s.done)) sides = sides.map((s) => ({ ...s, done: false }));
  const todo = sides.filter((s) => !s.done);
  const done = sides.filter((s) => s.done);
  const lineCount = (s) => (s?.lines ? `${s.lines} magenta line${s.lines > 1 ? 's' : ''}` : 'magenta lines');
  return `We're making a Christmas lights mockup of ONE house. I'm attaching every side at once. Each side has two photos:
- sideN-photo: the clean photo — this is the one you edit
- sideN-lines: the same photo, stamped "SIDE N", with magenta lines showing exactly where the lights go
${done.length ? `\nI'm also attaching ${done.map((s) => `side${s.n}-done`).join(' and ')} — a finished side. Match its look exactly.\n` : ''}
For each side, make ONE image with your image generator (never with code, Python or drawing tools — no pasted dots or color overlays): the clean photo turned into a photorealistic dusk/night photo of a professional Christmas light installation.

Lights: ${lightsFor(design, custom)}.

- Put bulbs exactly on every magenta line — follow each line's full length and every corner, about 12 inches apart, every bulb facing the same way — straight out from the house toward the street, all uniform, none tilted, sideways or crooked — so the glow shines back onto the house. Count the lines; each one must be lit, including any behind trees (bulbs glowing through the leaves).
- Light ONLY the magenta lines. Hips, ridges, other gutters, windows, trees, bushes, cars and anything else stay unlit. No magenta and no "SIDE N" stamp in the result.
- The color pattern must be perfectly regular on every line — check bulb by bulb so the order never breaks.
- Keep the house, roof, landscaping, vehicles, camera angle and framing exactly the same. Don't add, remove or change anything. Remove any on-screen overlays or text boxes (like a Street View label) naturally.
- Every side must look like the same night and the same install as the other sides: same bulbs, colors, spacing, brightness, sky and exposure. If a roofline lit on another side shows at the edge of this photo, light it to match.
- Deep blue evening sky, natural exposure, soft glow from the lights on the house and ground. It must look like a real photo good enough to show a customer.

Make exactly ${todo.length} image${todo.length > 1 ? 's' : ''} in THIS reply, in this order: ${todo.map((x) => `side ${x.n} (${lineCount(x)})`).join(', then ')}. Pair each sideN-photo with the sideN-lines that has the same number — some sides look alike, so go by the number. Make every side exactly once (never the same side twice) and don't stop or ask me anything until all ${todo.length} are done.`;
}

// Night "before" photo: same shot after dark, NO lights — the left side of the before/after slider.
export function buildNightPrompt() {
  return `Edit the uploaded house photo to show the exact same scene at night, about 30 minutes after sunset. THE MOST IMPORTANT RULE: THERE ARE ZERO LIGHTS ON ANYWHERE. Nobody is home and the power is off.

The ONLY light in the whole picture is the dim blue glow of the evening sky. Nothing on, in, or around the house glows:
- Porch lights: OFF (dark fixtures, no glow on the porch)
- Garage lights and the lights beside the garage door: OFF
- Windows: all DARK, with no lamps or glow from inside
- Front door, sidelights and transom glass: DARK
- Lamp posts, path lights, landscape lights and spotlights: OFF
- No Christmas lights. (Keep every decoration that's already there, like wreaths, garland, plants and pots, exactly as it is. Just no lights.)

Keep the house, rooflines, landscaping, camera angle, framing and composition completely unchanged, so it lines up perfectly with a lit-up version of the same photo. It must look like a REAL photo, as if someone stood in the same spot about 20 minutes after sunset and took it with an iPhone in Night mode. Keep the true colors of the house (the real brick, siding, trim and roof colors), with only a light natural evening coolness and no heavy blue filter or tint. The sky is a soft dusk blue, and the house and yard are clearly visible with natural detail and soft, even light. It should be darker than daytime but bright enough to see every part of the house easily. Do not make it murky, crushed, nearly black, stylized or painterly.

Before you finish, check every window, door, porch and fixture: if anything is glowing, turn it off. A warm yellow glow anywhere means the image is wrong.

Do not add, remove, move or reshape ANYTHING else: the same wreath, door, windows, driveway shape, walkway, curb, grass edges, plants, bushes, trees, mulch beds and every object stay exactly where and how they are. Only the time of day changes. Remove any on-screen overlays or text boxes (like a Street View label). Use your image generator, not code.`;
}

// "Show photo" prompt: Jude's original ChatGPT prompt, with the color filled in.
// These are just for the wow factor — no lines, no strict placement rules.
export function buildShowPrompt(design, custom, count, guides = false, bulbs = 0, extras = []) {
  const many = count > 1;
  const guideNote = guides
    ? `\n\nEach house photo (photo-sideN) comes with a matching lines photo (lines-sideN) — the same shot with our bulb map drawn on it. Use it as your guide for exactly where the lights go, and edit the clean photo-sideN.${bulbs ? `

BULB COUNT IS EXACT. In each lines photo, every run is drawn in its own color, with a short bar where the run starts and where it ends, and a dot for every single bulb (they're 12 inches apart). Each run is also labeled with its bulb count (e.g. "25 bulbs"). Put exactly one C9 bulb on each dot — no extra bulbs between dots and nothing past the end bars. That's ${bulbs} bulbs in total across the whole house; do not add more. Leave every roofline without dots dark. No dots, bars, colors, labels or numbers in the result — just the real lights.` : ''}`
    : '';
  return `Edit the uploaded house photo${many ? `s (${count} photos of the same house)` : ''} to create ${many ? 'photorealistic nighttime exterior images' : 'a photorealistic nighttime exterior image'} showing a professional Christmas light installation.${guideNote}

Use the original photo as the exact reference and keep the house, rooflines, landscaping, camera angle, and composition unchanged.

Install ${lightsFor(design, custom)} ${guides ? 'exactly on the dots in the lines photo (leave every other roofline dark)' : 'along all visible gutter lines, eaves, and gable edges'}, spacing the bulbs evenly about 12 inches apart, every bulb facing the same way — straight out from the house toward the street, all uniform, none tilted, sideways or crooked — so the glow shines back onto the house. Keep all ridge caps completely bare with no lights.${design === 'warm' && !custom?.trim() ? ' Use a clean, bright warm-white color temperature — not too yellow, matching real-world C9 warm white lights.' : ' Keep the color pattern perfectly regular — never break the order.'}

${extras.length ? `ALSO LIGHT THESE (marked with numbered green circles in the lines photo) with matching mini lights, wrapped neatly and evenly:\n${extras.join('\n')}\nOnly these — no other bushes, trees, columns or railings get lights. No green circles or numbers in the result.\n\n` : ''}Do not light any other trees or bushes — keep landscaping minimal and tasteful, leaving most bushes and trees unlit. No lights on cars.

Maintain realistic nighttime/dusk lighting, with natural exposure, accurate shadows, and the glow from the lights softly illuminating the house and immediate surroundings.

Do not add, remove, or alter any architectural elements, landscaping, or objects. Remove any on-screen overlays or text boxes (like a Street View label).

The result should look like a real photograph of a professional holiday lighting installation, suitable for a customer mockup.${many ? `

Make ${count} separate images — one for each house photo, each exactly once — all looking like the same night and the same install. Don't combine them into one image and don't add any text or labels.` : ''} Use your image generator, not code.`;
}

// Show-image prompt: ChatGPT edits ONE photo (the show photo Jude picks) and gets EVERY side's
// lines photo as the bulb map, so rooflines planned on other sides still get lit when they
// show up in this shot. Jude's original wording otherwise.
//   show: side number of the show photo · guideSides: side numbers that have a lines photo
export function buildShowImagePrompt(design, custom, show, guideSides = [], extras = [], opt = {}) {
  const base = opt.night ? 'night-show-photo' : `show-photo-side${show}`;
  if (opt.traced) {
    return `I'm attaching two photos of the same house from the same angle:
- ${base}: ${opt.night ? 'the house at night with no lights' : 'the clean photo'} — this is the ONLY photo you edit
- lines-show-photo: the same shot with bright green lines drawn where the lights go

Edit ${base} into a photorealistic photo of a professional Christmas light installation. Install ${lightsFor(design, custom)} ONLY along the bright green lines in lines-show-photo — every green line gets one straight row of bulbs along the roofline or edge right under it, from one end of the line to the other, bulbs evenly spaced about 12 inches apart, every bulb facing straight out toward the street.

STRICT: no green line = no lights. Every roofline, gutter, gable, window, door, bush and tree without a green line stays completely dark. Do not extend a run past the end of its green line. Lighting the whole house is wrong. Before you finish, check every lit spot has a green line in lines-show-photo, and remove any that don't.

Keep the house, rooflines, landscaping, camera angle, ${opt.night ? 'night lighting, ' : ''}and composition exactly the same. Do not turn on any porch, garage, wall or landscape lights. Soft warm glow from the bulbs onto the house right around them. No green lines in the result — just the real lights.

Make exactly ONE image. Use your image generator, not code.`;
  }
  const others = guideSides.filter((n) => n !== show);
  const guideNote = guideSides.length ? `

I'm attaching:
- ${base}: ${opt.night ? 'the show photo already at night with no lights' : 'the clean photo'} — this is the ONLY photo you edit
- ${guideSides.map((n) => `lines-side${n}`).join(', ')}: our bulb map for ${guideSides.length > 1 ? 'every side of the house' : 'the house'}${others.length ? (guideSides.includes(show) ? ` (side ${show} plus the other sides, shot from other angles)` : ' (shot from other angles than the show photo)') : ''}

In each lines photo, every run is drawn in its own color, with a short bar where it starts and ends, a dot for every single bulb (12 inches apart), and a label with its bulb count (e.g. "25 bulbs"). Use ALL the lines photos together to know exactly which rooflines get lights. If a run from any lines photo is visible in the show photo — even from a different angle, partly hidden, or at the edge — light it in the show photo with the same number of bulbs. Any roofline that has no run on any lines photo stays dark. Many rooflines in the show photo will stay dark — that's correct. If you're not sure a roofline has a run, leave it dark.${opt.runList?.length ? `

EXACT BULB COUNTS — these are the only lights on the whole house:
${opt.runList.map((x) => `- ${x}`).join('\n')}
TOTAL: ${opt.bulbs} bulbs for the entire house. The show photo must NEVER have more than ${opt.bulbs} bulbs — it will have fewer, because only the runs visible from its angle show. Count your bulbs before you finish. If you lit any roofline that isn't one of these runs, remove those lights. Lighting the whole house is wrong.` : ''}` : '';
  return `Edit the uploaded house photo (${base}) to create a photorealistic nighttime exterior image showing a professional Christmas light installation.${guideNote}

Use ${base} as the exact reference and keep the house, rooflines, landscaping, camera angle, ${opt.night ? 'night lighting, ' : ''}and composition unchanged. Do not turn on any porch, garage, wall or landscape lights.

Install ${lightsFor(design, custom)} ${guideSides.length ? 'exactly where the lines photos show bulbs' : 'along all visible gutter lines, eaves, and gable edges'}, spacing the bulbs evenly about 12 inches apart, every bulb facing the same way — straight out from the house toward the street, all uniform, none tilted, sideways or crooked — so the glow shines back onto the house. Keep all ridge caps completely bare with no lights.${design === 'warm' && !custom?.trim() ? ' Use a clean, bright warm-white color temperature — not too yellow, matching real-world C9 warm white lights.' : ' Keep the color pattern perfectly regular — never break the order.'}

${extras.length ? `ALSO LIGHT THESE (marked with numbered green circles in the lines photos) with matching mini lights, wrapped neatly and evenly, if they're in the show photo:\n${extras.join('\n')}\nOnly these — no other bushes, trees, columns or railings get lights. No green circles or numbers in the result.\n\n` : ''}Do not light any other trees or bushes — keep landscaping minimal and tasteful, leaving most bushes and trees unlit. No lights on cars.

Maintain realistic nighttime/dusk lighting, with natural exposure, accurate shadows, and the glow from the lights softly illuminating the house and immediate surroundings.

Do not add, remove, or alter any architectural elements, landscaping, or objects. No dots, bars, colored lines, labels or numbers in the result — just the real lights. Remove any on-screen overlays or text boxes (like a Street View label).

The result should look like a real photograph of a professional holiday lighting installation, suitable for a customer mockup. Make exactly ONE image — the show photo lit up. Don't edit or return the lines photos. Use your image generator, not code.`;
}

// Bushes-only quotes: one mockup per wrap spacing (Good / Better / Best), same photo each time.
const BUSH_COLORS = { warm: 'warm white LED mini lights (clean warm white, not too yellow)', cool: 'pure white LED mini lights', multi: 'multicolor LED mini lights (red, green, blue, yellow, orange, evenly mixed)' };
export function buildBushPrompt(color, spacing, which, single = false, rows = 0) {
  const s = Number(spacing) || 8;
  const look = s >= 10 ? 'a loose, light wrap — you can clearly see dark green bush between the rows of lights'
    : s >= 6 ? 'a medium wrap — even rows of lights with a little bush showing between them'
    : 'a tight, dense wrap — rows so close the whole bush glows, almost no dark gaps';
  return `Edit this photo into a photorealistic dusk/nighttime photo of a professional Christmas lighting install on the BUSHES only.

Wrap ${which?.trim() ? `these bushes: ${which.trim()}` : single ? 'the main bush in this photo (the one closest to the center)' : 'the bushes and shrubs in front of the house'} with ${BUSH_COLORS[color] || BUSH_COLORS.warm}, wrapped around each bush in neat even horizontal rows about ${s} inches apart, top to bottom, covering the whole bush evenly. That's ${look}.${Number(rows) > 0 ? ` COUNT THEM: exactly ${Number(rows)} rows of lights from the bottom of the bush to the top — no more, no fewer${Number(rows) <= 10 ? ', with wide dark green bands of bare bush between rows' : ''}.` : ''} Every lit bush gets the same spacing.

THE BUSH MUST LOOK EXACTLY LIKE THE PHOTO: same outline, same lumps, gaps, bare spots, lean and height, same size in the frame. Do NOT reshape, trim, smooth, round off, fill in, enlarge or tidy the bush in any way — a client will compare it to their real bush. Only ADD lights on top of the bush as it really is; each row follows the bush's real edge, bending in and out with it.

No lights on the roof, gutters, windows, trees, railings or anything other than those bushes. Keep the house, landscaping, bush shapes, vehicles, camera angle and framing exactly the same; don't add, remove or change anything. Remove any on-screen overlays or text boxes naturally.

Deep blue evening sky, natural exposure, the lights casting a soft glow on the ground and house wall right around the bushes. It must look like a real photo good enough to show a client.`;
}

// Copy-paste prompt for Jude's own ChatGPT (free with his plan): drag in every bush photo
// (named bush1.jpg, bush2.jpg… by the Hub's download button) + this → one SEPARATE image per
// bush per spacing option, all in one reply.
//   bushes: [{ n: 1, label: 'left of porch' }], options: [{ name: 'Good', spacing: 12 }]
export function buildBushChatPrompt(color, options, bushes) {
  const total = bushes.length * options.length;
  const rowsFor = (b, o) => (Number(b.h) > 0 ? Math.max(1, Math.ceil((Number(b.h) * 12) / Number(o.spacing))) : null);
  const plan = bushes.map((b) => {
    const size = Number(b.h) > 0 ? ` — ${b.h} ft tall${Number(b.around) > 0 ? `, ${b.around} ft around the base` : ''}${b.cone ? ', cone shaped' : ''}` : '';
    const lines = options.map((o) => { const r = rowsFor(b, o); return `   - bush${b.n} ${o.name}: ${r ? `EXACTLY ${r} rows of lights` : `rows about ${o.spacing} inches apart`} (${o.spacing}" apart)`; }).join('\n');
    return `bush${b.n}.jpg${b.label ? ` (${b.label})` : ''}${size}\n${lines}`;
  }).join('\n\n');
  const order = bushes.map((b) => options.map((o) => `bush${b.n} ${o.name}`).join(', ')).join(', then ');
  return `I'm attaching ${bushes.length} bush photo${bushes.length > 1 ? 's' : ''}. For EACH bush, make ${options.length} separate images with your image generator (never code or drawing tools) — one per lighting option. Here's every bush's real size and the exact number of light rows for each image:

${plan}

That's ${total} separate images total, in this order: ${order}. Each one is its own image, never a collage or side-by-side.

Every image: that bush's photo turned into a photorealistic dusk/night photo with the main bush in the photo wrapped in ${BUSH_COLORS[color] || BUSH_COLORS.warm}. COUNT THE ROWS: each image must have exactly the number of horizontal rows of lights listed above for it — no more, no fewer — spread evenly from the bottom of the bush to the top, each row going all the way around the bush. Fewer rows = big dark green gaps between them; more rows = the bush glows.

THE BUSH MUST LOOK EXACTLY LIKE THE PHOTO: same outline, same lumps, gaps, bare spots, lean and height, same size in the frame. Do NOT reshape, trim, smooth, round off, fill in, enlarge or tidy the bush in any way — a client will compare it to their real bush. Only ADD lights on top of the bush as it really is; each row follows the bush's real edge, bending in and out with it.

Only that bush gets lights — nothing on the house, roof, trees or other bushes. Keep everything else in each photo exactly the same: same framing, nothing added or removed. No text or labels on the images. Deep blue evening sky, natural exposure, soft glow on the ground around the bush. Real-photo look, good enough to show a client. The images of the same bush must match each other exactly except the number of rows.

In your text reply, say which image is which ("bush# – option") — never print any text on the images themselves. Do ONE bush at a time and look back at its original photo before each image. Make all ${total} without stopping to ask me anything; if you run out of room, keep going in your next message when I say "continue".`;
}

// Bush mockup from a photo with the wraps painted on as magenta guide lines (src/lib/bushGuides.js).
export function buildBushGuidePrompt(color, rows) {
  const n = Number(rows) || 0;
  return `Edit this photo into a photorealistic dusk/nighttime photo of a professional Christmas lighting install on ONE bush.

The bright magenta curved lines painted across the bush are installation guides — there are exactly ${n} of them. Put one neat string of ${BUSH_COLORS[color] || BUSH_COLORS.warm} exactly along each magenta line, following each line's full length and curve, wrapping around the bush. That's exactly ${n} rows of lights — never add rows between the lines, never merge or skip a line. Where the lines are far apart, the dark green bush shows between the rows; where they're close together, the bush glows. Then remove every trace of magenta; none may remain.

THE BUSH MUST LOOK EXACTLY LIKE THE PHOTO: same outline, lumps, gaps, lean, height and size in the frame. Do NOT reshape, trim, smooth, round off or tidy it. Nothing else gets lights — not the house, roof, trees or other bushes. Keep everything else exactly the same: framing, house, landscaping, cars. No text or labels.

Deep blue evening sky, natural exposure, soft glow on the ground and wall right around the bush. It must look like a real photo good enough to show a client.`;
}

// Outline prompt (Jude's door prompt, 12-05): real commercial mini strands, not dots or an LED strip.
const outlinePrompt = (where, surface, onMain) => `Edit this exact photo. Add professional warm white LED mini Christmas lights outlining ${where}.

Make the mini lights look like an actual commercial-grade Christmas light strand, with thin, discreet wiring and individual bulbs naturally pointing in alternating directions, both inward and outward. Keep the overall strand straight and neatly installed, but give the individual bulbs realistic positioning, natural light diffusion, and a soft warm white glow.

Do not make the lights look like perfectly aligned dots, an LED strip, or a continuous glowing line. Use realistic 5mm wide-angle LED mini lights with approximately 4-inch spacing.

${onMain ? `Keep the same dusk lighting, and keep every light already in the photo (like the roofline lights) exactly as it is, with` : 'Make it look like a real photograph taken at dusk, with'} natural light reflecting softly onto ${surface}.

Preserve the house, landscaping, existing decorations, camera angle, framing, and architectural details. Do not add any other lights, people, text, or decorations. Photorealistic, not a digital rendering.`;

export function buildAddonPrompt(x, onMain = false) {
  const t = `${x.label || ''} ${x.sub || ''}`;
  if (/garage/i.test(t)) return outlinePrompt('the top and both sides of the garage door opening, following the trim around the opening (not on the garage door panels themselves), with each line kept straight and the corners crisp', 'the surrounding brick or siding, the garage door trim, and the driveway just in front of the door', onMain);
  if (/door/i.test(t)) return outlinePrompt('ONLY the front door itself — the top and both sides of the narrow trim right around the door, hugging the door (not the porch opening, not the porch columns, not the porch ceiling, not any window next to the door)', 'the surrounding brick, the door trim, the porch and its columns', onMain);
  const what = /walkway|path|stake/i.test(t) ? 'warm white C9 stake lights lining both edges of the walkway, evenly spaced about 12 inches apart, low to the ground'
    : /tree|trunk/i.test(t) ? 'warm white mini lights tightly spiral-wrapped up the tree trunk(s), evenly spaced wraps from the ground to where the branches start'
    : /bush|shrub|hedge|holly/i.test(t) ? 'warm white mini lights wrapped evenly over the bushes like a net, covering the whole front face'
    : /wreath/i.test(t) ? 'a 24 inch lit evergreen wreath with a red bow hung centered on the front door'
    : /icicle/i.test(t) ? 'warm white icicle lights hanging evenly along the gutter line'
    : /garland/i.test(t) ? 'lit evergreen garland with warm white lights draped along the railing/doorway'
    : /window/i.test(t) ? 'warm white mini lights outlining each window frame in clean straight lines'
    : /door/i.test(t) ? 'warm white mini lights outlining the front door frame in clean straight lines'
    : /garage/i.test(t) ? 'warm white mini lights outlining the garage door opening in clean straight lines'
    : `warm white Christmas lights: ${t.trim() || 'as described'}`;
  return `Edit this exact photo. Add professional Christmas lights: ${what}. Only add the lights. Keep the house, yard, camera angle, framing and everything else exactly the same. ${onMain ? 'Keep the same dusk lighting, and keep every light already in the photo exactly as it is.' : 'Make it look like a real photo taken at dusk with the lights on and glowing.'} Do not turn on any porch, garage or window lights. No people, no text, no extra decorations.`;
}

// Main showcase photo straight from their plain photo: dusk + C9 roofline (when no roofline mockup exists yet).
export const ROOF_DUSK_PROMPT = 'Edit this exact photo. Change it to dusk, just after sunset, with a deep blue sky. Add professional warm white C9 Christmas lights along the entire roofline: every gutter line and every gable edge, each bulb evenly spaced about 12 inches apart in clean straight lines, glowing warmly. Soft warm light reflects on the roof edges and siding below the lights. Do not turn on any porch, garage, wall or landscape lights, and keep the windows dark. Preserve the house, landscaping, driveway, camera angle, framing, and architectural details exactly. Do not add any other lights, people, text, or decorations. Photorealistic, not a digital rendering.';
