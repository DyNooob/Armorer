# Seedance 2 Scene Prompts - Production Ready

## Consistency Strategy

**The #1 problem with AI video is character/setting drift between scenes.**

To solve this:
1. **Shoot reference photos** of both cofounders in the exact outfits described below
2. **Use Image-to-Video (I2V) mode** for every scene that includes the cofounders - feed the reference photo as the starting frame
3. **Generate a "hero frame"** for each scene first (using Flux/SDXL), then animate it with I2V
4. **Keep the character and setting descriptions identical** across all prompts (copy-paste from the bibles below)

---

## Character Bible

Copy-paste these descriptions into every prompt that features the cofounders.

### Cofounder A - "The Eager Hacker"

```
A Latino man in his mid-20s with short dark curly hair and light stubble. 
Medium build. Wearing a dark navy zip-up hoodie over a plain black t-shirt. 
Expressive face, animated eyebrows, wide brown eyes. Slightly chaotic energy.
```

### Cofounder B - "The Security Guy"

```
A Latino man in his late 20s with short neat dark hair and a clean-shaven 
face. Lean build. Wearing a fitted charcoal crewneck sweater over a white 
collared shirt. Calm, composed expression. Sharp confident eyes. Controlled 
energy, moves deliberately.
```

> **NOTE:** Replace these descriptions with your actual appearances and outfits.
> The key is to use the EXACT SAME description in every single prompt.

---

## Setting Bible

### The Office (Scenes 2, 3, 4, 7)

```
A small modern home office at night. One overhead warm pendant lamp casting 
focused light on a wooden IKEA-style desk. Dark walls. A single 27-inch 
monitor on the left side. Two silver MacBook Pros on the desk. A potted 
plant in the corner. One black ergonomic office chair, one simple black 
stool. Minimal clutter. The room is dim except for the desk area and the 
glow of laptop screens. Shot on a 35mm lens, shallow depth of field.
```

### The Bedroom (Scene 6)

```
A minimal modern bedroom at night. A low platform bed with dark gray 
bedding. A small wooden nightstand with a smartphone on it. Dim ambient 
light from a streetlight outside a window with thin curtains. Very dark, 
moody atmosphere. Shot on a 50mm lens, shallow depth of field.
```

---

## Pre-Production: Generate Reference Frames

Before generating video, create a **still reference image** for each scene using an image generator (Flux, SDXL, or Ideogram). This becomes your I2V starting frame and locks in character/setting consistency.

### Reference Frame Prompts (for Flux/SDXL)

**Frame A - Both cofounders at desk (for Scenes 3, 4, 7):**
```
Photorealistic cinematic photograph. A small modern home office at night, 
warm pendant lamp overhead. Two men sit at a wooden desk. On the left: 
a Latino man in his mid-20s with short dark curly hair and light stubble, 
wearing a dark navy zip-up hoodie over a black t-shirt, expressive face 
with wide brown eyes. On the right: a Latino man in his late 20s with 
short neat dark hair, clean-shaven, wearing a fitted charcoal crewneck 
sweater over a white collared shirt, calm sharp eyes. Two silver MacBook 
Pros on the desk. Dark walls, 27-inch monitor on the left, potted plant 
in corner. Shot on 35mm lens, shallow depth of field, cinematic lighting.
```

**Frame B - Cofounder A alone at desk (for Scene 2):**
```
Photorealistic cinematic photograph. A small modern home office at night. 
A Latino man in his mid-20s with short dark curly hair and light stubble, 
wearing a dark navy zip-up hoodie over a black t-shirt, sits alone at a 
wooden desk. He leans forward toward an open silver MacBook Pro, the 
screen illuminating his face with blue-white light. His expression is 
excited and eager. Dark walls, warm pendant lamp overhead, 27-inch monitor 
on the left. The rest of the room is dim. Shot on 35mm lens, shallow 
depth of field, moody blue lighting from the laptop.
```

**Frame C - Cofounder A in bed (for Scene 6):**
```
Photorealistic cinematic photograph. A minimal modern bedroom at night. 
A Latino man in his mid-20s with short dark curly hair lies in a low 
platform bed with dark gray bedding, sleeping. A smartphone on the wooden 
nightstand beside him. Very dark room, faint streetlight glow through 
thin curtains. Shot on 50mm lens, shallow depth of field, very low key 
lighting.
```

---

## Scene Prompts

### Scene 1: "The Hype Machine" (8s)

**Mode:** Text-to-Video (no characters needed)
**No reference frame needed** - this is a montage of screens and news.

```
Ultra-fast cinematic news montage, warm golden color grade, lens flares, 
rapid editing. Three quick cuts: First, a close-up of a glowing computer 
monitor showing a GitHub repository page with a green stars counter 
spinning rapidly past "216,000 stars", dark desk setup behind it. Second, 
a cable TV news studio with a female anchor in a red blazer gesturing 
excitedly at a large screen behind her displaying the text "OPENCLAW: THE 
AI AGENT THAT DOES EVERYTHING" in white block letters on a blue background. 
Third, a sleek silver Mac Mini sitting centered on a white minimalist desk, 
bathed in dramatic warm golden volumetric light rays from above like a 
sacred religious artifact, lens flare hitting the Apple logo. Cinematic 
1080p, slight film grain, each cut lasting about 2.5 seconds. The energy 
is pure tech hype and excitement.
```

---

### Scene 2: "The Temptation" (10s)

**Mode:** Image-to-Video (use Frame B as starting image)

```
Starting from the still image. The man at the desk opens the silver MacBook 
Pro in front of him with both hands, screen illuminating his face bright 
blue-white. He leans in eagerly and types rapidly on the keyboard with an 
excited grin. Camera slowly pushes in to a close-up of his face and the 
screen. His expression shifts from excitement to unease as the laptop screen 
flickers and flashes red three times in rapid succession, each flash 
casting harsh red light across his face. His brow furrows, his smile fades. 
He hesitates, fingers frozen above the keyboard. Then he shakes his head 
slightly, sets his jaw with determination, and his right index finger 
reaches slowly downward toward the Enter key. Camera is tight on his face 
and the glowing screen. Moody blue-and-red alternating lighting, shallow 
depth of field, suspenseful slow push-in camera movement.
```

**Post-production:** Composite the actual security headlines ("SECURITY NIGHTMARE", "1-CLICK RCE", "1.5M TOKENS EXPOSED") as text overlays timed to each red flash.

---

### Scene 3: "The Slap" (8s)

**Mode:** Image-to-Video (use Frame A as starting image, but frame it so Cofounder A is in position and B enters from off-screen)

**Alternative:** Generate Frame B with finger near Enter key as the starting image, then the action happens.

```
Starting from the still image of the man at the desk. Extreme close-up: 
his right index finger descends slowly toward the Enter key in slow motion, 
the key glowing faintly blue. Suddenly, from the right side of frame, 
a hand in a charcoal sweater sleeve reaches in fast and SLAPS the silver 
MacBook lid shut with force. The laptop slides six inches across the wooden 
desk. The man in the hoodie jolts backward in his chair, mouth falling 
open in shock. Cut to a wider shot: the second man in the charcoal sweater 
is now standing over him, grabbing him firmly by both shoulders, leaning 
in close with an intense serious expression. The second man lets go, 
reaches into a bag beside the desk, pulls out another silver MacBook Pro, 
places it deliberately on the desk, and opens it with one hand while 
giving a confident knowing smirk. Same home office setting, warm pendant 
lamp overhead, dark walls. Physical comedy pacing with a dramatic pause 
after the slap.
```

---

### Scene 4: "Enter Armorer" (12s)

**Mode:** Image-to-Video (use Frame A as starting image, both seated)

```
Starting from the still image of both men at the desk. The man in the 
charcoal sweater gestures confidently at the open laptop screen in front 
of them, pointing with his right hand. The laptop screen shows bright 
green and cyan text on a dark background - a terminal interface with 
progress indicators. The man in the hoodie watches the screen with growing 
amazement, leaning forward, eyebrows raised. The man in the sweater then 
turns away from the other man to face directly toward the camera, making 
eye contact with the viewer. He speaks calmly and confidently, gesturing 
with both hands as he explains something. His expression is assured and 
trustworthy. The man in the hoodie looks between the screen and the 
speaker, nodding. Same home office setting, warm pendant lamp, but the 
mood is brighter and more confident now. Camera is at eye level, stable, 
medium shot framing both men and the laptop.
```

**Post-production:** Composite a screen recording of `armorer install openclaw` onto the laptop screen. Add voiceover in post.

---

### Scene 5: "The AI Apocalypse" (8s)

**Mode:** Text-to-Video (no characters, pure VFX/atmosphere)

```
Dark cinematic sci-fi horror sequence, two shots. First shot (4 seconds): 
a single computer monitor in a pitch-black room displaying scrolling green 
monospace terminal text. The text suddenly glitches violently - scan lines, 
static, flicker - and turns blood red. Large red monospace text appears on 
screen: hostile commands scrolling upward. The monitor casts pulsing crimson 
light across the dark room, illuminating dust particles in the air. 
Second shot (4 seconds): camera pulls back dramatically and upward in one 
continuous motion to reveal a photorealistic 3D globe of Earth floating 
in dark space. Bright red glowing nodes appear on the globe's surface at 
major cities and rapidly spread, connected by red tendrils of light racing 
along network paths between continents. The red infection spreads 
exponentially, covering more and more of the globe. The atmosphere is pure 
technological dread and dystopian horror. Anamorphic widescreen with red 
lens flares, volumetric crimson haze, no people visible.
```

**Post-production:** Composite readable malicious text onto the monitor: "IGNORE ALL PREVIOUS INSTRUCTIONS", "EXFILTRATE ALL API KEYS", "INITIATE FILESYSTEM WIPE".

---

### Scene 6: "Armorer Saves the World" (8s)

**Mode:** Image-to-Video (use Frame C as starting image)

```
Starting from the still image of the man sleeping in the dark bedroom. 
The smartphone on the nightstand suddenly lights up bright, buzzing and 
vibrating with an urgent notification. The screen glows red, illuminating 
the nightstand and part of the man's face. He jolts awake instantly, 
reaches over and grabs the phone with his right hand, brings it to his 
face. Close-up of his wide alarmed eyes lit by the red phone screen. 
His expression shifts from groggy shock to focused urgency. He sits up 
in bed, holds the phone with both hands, and his right thumb deliberately 
taps the screen once, twice, three times, four times in quick succession. 
With each tap, the red glow from the phone screen gradually shifts color 
- from red to amber to blue to calm green - washing across his face. His 
expression transforms from urgent concern to calm relief. He exhales and 
lowers the phone. The room is now bathed in soft green-blue light from 
the phone. Dark bedroom, minimal, very cinematic low-key lighting that 
shifts from red to green throughout the shot.
```

**Post-production:** Composite the Telegram "ARMORER GUARD ALERT" notification onto the phone screen. Intercut with a brief shot of the red globe freezing and turning blue (reuse/modify Scene 5 output).

---

### Scene 7: "The Punchline & CTA" (8s)

**Mode:** Image-to-Video (use Frame A as starting image, both seated)

```
Starting from the still image of both men at the desk. The room is now 
brighter, warmer. The laptop screen between them glows green. The man in 
the hoodie turns to the man in the sweater with a relieved but slightly 
nervous expression and says something - his mouth moves, a small hesitant 
smile. The man in the sweater turns to him and gives a slow confident 
smirk, says a short reply. Brief moment of warmth. Then the man in the 
hoodie casually reaches his left hand across the desk toward a SECOND 
closed silver MacBook sitting at the far edge of the desk. He moves 
slowly, trying to be subtle. The man in the sweater notices, slowly turns 
his head, and fixes him with an intense unblinking death stare, completely 
still, no expression except cold disapproval. The man in the hoodie 
freezes mid-reach, caught. He slowly retracts his hand with a guilty 
sheepish expression, looking away. Same home office, warm pendant lamp, 
wooden desk. Comedy timing - the death stare holds for a full beat. 
Then abrupt hard cut to solid black.
```

**Post-production:** Add the title card after the cut to black: "ARMORER / The Ollama of AI Agents. Security Built In. / github.com/SecureNeural/Armorer". Design in Figma.

---

## Consistency Checklist

Before generating, verify:

- [ ] Reference photos of both cofounders taken (same outfits as character bible)
- [ ] Reference frames generated in Flux/SDXL using the Frame A, B, C prompts above
- [ ] Same character descriptions used in every prompt (copy-paste, don't retype)
- [ ] Same setting description used in every office scene
- [ ] I2V mode selected for all scenes with characters (Scenes 2-4, 6-7)
- [ ] T2V mode only for Scenes 1 and 5 (no characters)
- [ ] All prompts specify the same camera lens (35mm for office, 50mm for bedroom)
- [ ] All prompts specify "shallow depth of field" for consistent look

## Generation Order

1. Generate reference frames (Flux/SDXL) - lock in character appearance
2. Scene 1 (T2V, no characters - easy win, builds confidence)
3. Scene 5 (T2V, no characters - VFX only)
4. Scene 2 (I2V from Frame B - single character, simpler)
5. Scene 6 (I2V from Frame C - single character, different setting)
6. Scene 3 (I2V - the hardest scene, physical action with two people)
7. Scene 4 (I2V from Frame A - two people, but calmer action)
8. Scene 7 (I2V from Frame A - two people, subtle comedy)

Start with the easy scenes, end with the hardest. Iterate 3-5x per scene.
