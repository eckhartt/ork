# Rebuild with: python3 assets/mascot/build-rig.py
import re, xml.etree.ElementTree as ET
from pathlib import Path
REPO = Path(__file__).resolve().parents[2]
root=ET.parse(REPO / 'assets/logo.svg').getroot()
paths={p.get('id'):p for p in root.iter('{http://www.w3.org/2000/svg}path')}
def art(ids):
    out=[]
    for i in ids.split():
        p=paths['path'+i]; fill=re.search(r'fill:([^;]+)',p.get('style')).group(1)
        transform=f' transform="{p.get("transform")}"' if p.get('transform') else ''
        out.append(f'<path fill="{fill}" d="{p.get("d")}"{transform}/>')
    return ''.join(out)
def group(name,ids,extra=''):
    return f'<g data-part="{name}">{extra}{art(ids)}</g>'
head_ids='4185 4205 4187 4207 4189 4193 4195 4201 4250 4203 4245 4199 4212 4489'
head_d=paths['path4258'].get('d')
head_d=head_d[:head_d.index('-3.4879')]+'C280 382 294 403 312 401 C333 399 356 379 369.64 347.75'+head_d[head_d.index('c0.32715'):]
body_ids='4523 4543 4528 4384 4360 4530 4374 4379 4296 4548 4401 4555 4406 4408 4410 4412 4790 4783 4816 4551 4553 4253 4615 4742 3922 4744 3827 3825 3900 3927 3932 4202 4208 4223 4213 4218 4246 4267 4265 4284 4270 4286 4272 4288 4274 4290 4277 4292 4279 4294 4282'
left_ids='3870 3866 3868 4136 3872 3874 4141 4146'
right_ids='3839 3847 3829 3845 3837 3831 3843 4131 3835 4118 3841 4126 3833 4116'
right_arm='4426 4445 4474 4519 4476 4481 4521 4483 4487 4485 4517 4511 4513 4515 4151 4173 4301 4323'
# Coordinate space follows the source SVG, with room for lifted arms and feet.
svg='''<svg xmlns="http://www.w3.org/2000/svg" viewBox="120 180 410 460" fill="none">
<title>ork rave mascot</title>
<desc>Articulated adaptation of “orc warrior” by tzunghaor, from the project logo. Original artwork is public domain. Glow sticks, headphones and animation rig added for ork.</desc>
<defs>
<clipPath id="ork-neck"><path d="M235 230H435V346L370 347C350 386 330 403 312 401C293 404 277 382 263 374H235Z"/></clipPath>
<clipPath id="ork-body-shade"><path d="M245 404H415V477H245Z"/></clipPath>
<clipPath id="ork-left-leg"><path d="M240 470H336V560H240Z"/></clipPath>
<clipPath id="ork-right-leg"><path d="M336 470H415V562H336Z"/></clipPath>
</defs>
<ellipse data-part="shadow" cx="323" cy="602" rx="108" ry="12" fill="#000" opacity=".22"/>
<g data-part="root">
'''
svg+=group('left-leg',left_ids,'<g clip-path="url(#ork-left-leg)">'+art('3876 3895')+'</g>')
svg+=group('right-leg',right_ids,'<g clip-path="url(#ork-right-leg)">'+art('3876 3895')+'</g>')
svg+='<g data-part="upper">'
svg+=group('left-arm','4345 4347', '''<path d="M260 410Q233 403 224 439" stroke="#abc837" stroke-width="33" stroke-linecap="round"/>
<g data-part="glowstick"><path d="M205 315L212 509" stroke="#151d24" stroke-width="14" stroke-linecap="round"/><path d="M205 315L212 509" stroke="var(--rave-primary, #b3ff68)" stroke-width="9" stroke-linecap="round"/><path d="M204 320L206 398" stroke="#efffdc" stroke-width="3" stroke-linecap="round"/></g>''')
# Hand is a child of the arm and sits over its stick.
svg=svg[:-4]+art('4302 4321')+'</g>'
svg+=group('body',body_ids,'''<path fill="#abc837" d="M273 365Q310 385 372 352Q408 360 429 396L392 422V477H265Q242 460 249 424Q244 392 273 365Z"/>
<g clip-path="url(#ork-body-shade)">'''+art('4260')+'</g>')
svg+=group('right-arm',right_arm, '<path d="M398 383Q420 400 402 438" stroke="#abc837" stroke-width="38" stroke-linecap="round"/>')
svg+='<g data-part="head">'+art('4185')+f'<path fill="#abc837" d="{head_d}"/>'
svg+='<g clip-path="url(#ork-neck)">'+art('4260')+'</g>'+art(head_ids.replace('4185 ',''))
svg+='''<g data-part="headphones"><path d="M276 310C270 255 371 237 393 300" stroke="#17212b" stroke-width="14" stroke-linecap="round"/><path d="M276 302C279 261 365 247 388 290" stroke="var(--rave-secondary, #b8a0ff)" stroke-width="4" stroke-linecap="round"/><rect x="268" y="294" width="15" height="31" rx="7" fill="#17212b" transform="rotate(12 275 310)"/><rect x="376" y="285" width="24" height="38" rx="10" fill="#17212b" transform="rotate(19 388 304)"/><path d="M390 295L386 313" stroke="var(--rave-secondary, #b8a0ff)" stroke-width="5" stroke-linecap="round"/></g>
</g></g></g></svg>'''
(REPO / 'assets/mascot/rave-orc.svg').write_text(svg)
