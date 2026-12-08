import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const width = 1024;
const height = 1536;
const geminiModelUrl = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image';
const maxBody = 20 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

const editRules = {
  top: 'Replace the previous top completely, including the neckline, shoulders, cuffs, and both sleeves. If the replacement is sleeveless or cap-sleeved, remove all previous long sleeve fabric and reconstruct naturally exposed arms on both sides. Keep any existing jacket, coat or other outer layer intact. Preserve the face, hair, hands, bottoms and footwear.',
  outer: 'Keep the original inner top visible through the opening and naturally cover it only where the outer garment drapes. Preserve the face, hair, hands, bottoms and footwear.',
  bottom: 'Replace only the bottoms. Preserve the existing top and its hem, outerwear, hands and footwear. Show only natural occlusion changes caused by the new hem.',
  shoes: 'Edit both feet and footwear only. Remove the original shoes completely before fitting the new ones. Match the heel, sole, toe, color and shape from the reference. Keep trouser length and cuffs. Boots go under long trouser hems. Preserve uncovered skin and the original floor shadow, except where occluded by the new shoes.',
  hat: 'Replace or add only the hat. Preserve the face, expression, hair below the hat, clothing and body.',
};

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  let byteLength = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    byteLength += chunk.length;
    if (byteLength > maxBody) break;
    chunks.push(chunk);
  }
  if (byteLength > maxBody) {
    request.resume();
    return null;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function pngFromDataUrl(value, maxSize) {
  if (typeof value !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value.slice(22), 'base64');
  if (bytes.length < 33 || bytes.length > maxSize || !bytes.subarray(0, 8).equals(pngSignature)) return null;
  return { bytes, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function promptFor(category, operation, innerTop, outerLength, bootcut) {
  const outerInstruction = operation === 'add'
    ? 'Add the new garment over the existing top. Do not replace or add to the inner clothing. Choose the opening and fastening based on the reference garment design.'
    : 'Replace the old outer garment entirely. No old lapels, collar, buttons, cuffs or hem may remain.';
  return [
    'A precise, photorealistic single-garment edit of image 1. Image 1 is the source for the person, pose, framing, background and all garments that are staying.',
    'Image 2 is a reference for the one new garment only. Match its color, pattern, material, silhouette and visible details. Render it with believable seams, shadows and drape.',
    editRules[category],
    category==='bottom'&&bootcut===true?'Follow the bootcut denim silhouette in image 2. Fit the thigh, taper to the knee, and flare visibly outward from BELOW both knees through the full-length hems. Each hem must be noticeably wider than its knee, drape naturally over the original shoes, and match the reference wash and stitching. Keep both legs separate and symmetrical in a front pose. Do not render straight, skinny, tapered, or cropped legs.':'',
    category==='top'&&innerTop===true?'Remove the old inner garment in full, including its collar, neckline, placket, visible cuffs, and hem. The selected top must be the only garment under the jacket. If the replacement is a lace-trim V-neck knit, show its complete V neckline and natural skin above it with no old collar or undershirt. Preserve the jacket and lapels.':'',
    category === 'outer' ? outerInstruction : '',
    category==='outer'?'Use image 2 as the authority for the hem length, neckline, closures, cuffs, and hood. Preserve any hood, resting down behind the neck, and keep the original high collar and asymmetric buttons when present. Do not invent suit lapels or stretch a waist-length garment. Preserve the inner clothing where visible.':'',
    category==='outer'&&outerLength==='short'?'The reference is a short garment. Keep its hem around the waist or upper hip and preserve the waistband and ribbing when present.':'',
    category==='outer'&&outerLength==='long'?'Preserve the long reference hem and show natural overlap over the trousers.':'',
    'Edit only where the mask is transparent. Preserve camera, scale, orientation, body shape and all pixels outside the editable region. Do not add accessories, change other items, or reframe the shot.',
  ].join(' ');
}

function fromLocalPage(request) {
  return request.headers.origin === `http://${request.headers.host}` &&
    /^application\/json(?:;|$)/i.test(request.headers['content-type'] || '');
}

async function geminiError(response) {
  const failure = await response.json().catch(() => null);
  const details = failure?.error?.details;
  const reason = Array.isArray(details) ? details.find(detail => detail?.reason)?.reason : null;
  if (reason === 'API_KEY_INVALID' || response.status === 401) return 'Gemini가 API 키를 인증하지 못했어요.';
  if (response.status === 403) return 'Gemini 프로젝트에 모델 호출 권한이 없어요.';
  if (response.status === 404) return 'Gemini 프로젝트에서 이미지 모델을 찾을 수 없어요.';
  if (response.status === 429) {
    const violations = Array.isArray(details) ? details.flatMap(detail => Array.isArray(detail?.violations) ? detail.violations : []) : [];
    const freeTier = violations.some(violation => /free.?tier/i.test(String(violation?.quotaId || '') + ' ' + String(violation?.quotaMetric || '')));
    const zeroLimit = /\blimit:\s*0\b/i.test(failure?.error?.message || '');
    if (freeTier || zeroLimit) return 'Gemini 이미지 모델에 사용 가능한 할당량이 없어요. 키가 속한 프로젝트의 결제 등급과 한도를 확인해 주세요.';
    return 'Gemini 프로젝트 사용 한도에 도달했어요. 프로젝트의 결제 설정과 사용량을 확인해 주세요.';
  }
  return 'Gemini가 요청을 처리하지 못했어요.';
}

export async function checkGemini(geminiKey, fetchImage = fetch) {
  if (!geminiKey) return 'GEMINI_API_KEY가 설정되지 않았어요.';
  try {
    const response = await fetchImage(geminiModelUrl, {
      headers: { 'x-goog-api-key': geminiKey },
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? null : `${await geminiError(response)} (HTTP ${response.status})`;
  } catch {
    return 'Gemini 인증 서버에 연결하지 못했어요.';
  }
}

async function editWithGemini(response, geminiKey, fetchImage, body, source, reference) {
  const photo = file => ({ inlineData: { mimeType: 'image/png', data: file.bytes.toString('base64') } });
  try {
    const upstream = await fetchImage(`${geminiModelUrl}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        contents: [{ parts: [
          { text: promptFor(body.category, body.operation, body.innerTop, body.outerLength, body.bootcut).replace('Edit only where the mask is transparent.', "Edit only the selected item’s region. Keep the face and all other garments unchanged.") },
          photo(source), photo(reference),
          ...(Array.isArray(body.details)?body.details.slice(0,2).map(wardrobePhoto).filter(Boolean):[]),
        ] }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '2:3', imageSize: '1K' } },
      }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!upstream.ok) return sendJson(response, 502, { error: `${await geminiError(upstream)} (HTTP ${upstream.status})` });
    const result = await upstream.json();
    const image = result.candidates?.flatMap(candidate => candidate.content?.parts || [])
      .find(part => !part.thought && part.inlineData?.data && /^image\/(png|jpeg|webp)$/.test(part.inlineData.mimeType))?.inlineData;
    if (!image) return sendJson(response, 502, { error: 'Gemini에서 완성된 착장 사진을 받지 못했어요.' });
    if(body.category==='bottom'&&body.bootcut===true){
      const result=await inspectWardrobeImage('The first image is the edited fitting. The second is the reference jeans. Return JSON {"matches":true} only if both legs clearly narrow around the knee and visibly flare wider below the knee, with full-length hems and no straight or tapered leg. Compare the shape to the reference. If unclear, return {"matches":false}.',[{inlineData:image},photo(reference)],geminiKey,fetchImage);
      if(result.matches!==true)return sendJson(response,422,{error:'부츠컷의 밑단 퍼짐이 확인되지 않아 사진을 적용하지 않았어요.'});
    }
    return sendJson(response, 200, { image: `data:${image.mimeType};base64,${image.data}` });
  } catch {
    return sendJson(response, 502, { error: 'Gemini 이미지 서버에 연결하지 못했어요.' });
  }
}

async function editImage(request, response, apiKey, geminiKey, fetchImage) {
  if (!fromLocalPage(request)) return sendJson(response, 403, { error: '온도 옷장 화면에서 다시 시도해 주세요.' });
  if (!apiKey && !geminiKey) return sendJson(response, 503, { error: '착장 생성에 사용할 API 키를 설정해 주세요.' });

  const body = await readJson(request);
  if (!body || !Object.hasOwn(editRules, body.category) || !['add', 'replace'].includes(body.operation)) return sendJson(response, 400, { error: '편집할 의류 종류를 확인해 주세요.' });
  const source = pngFromDataUrl(body.source, 8 * 1024 * 1024);
  const reference = pngFromDataUrl(body.reference, 5 * 1024 * 1024);
  const mask = pngFromDataUrl(body.mask, 4 * 1024 * 1024 - 1);
  if (!source || !reference || !mask || source.width !== width || source.height !== height ||
      mask.width !== width || mask.height !== height || !reference.width || !reference.height ||
      reference.width > 768 || reference.height > 768) {
    return sendJson(response, 400, { error: '모델과 상품 사진을 읽을 수 없어요.' });
  }

  if (geminiKey) return editWithGemini(response, geminiKey, fetchImage, body, source, reference);

  const form = new FormData();
  form.set('model', 'gpt-image-2.6-sunburst');
  form.set('size', `${width}x${height}`);
  form.set('quality', 'medium');
  form.set('output_format', 'png');
  form.append('image[]', new Blob([source.bytes], { type: 'image/png' }), 'current-fitting.png');
  form.append('image[]', new Blob([reference.bytes], { type: 'image/png' }), 'selected-garment.png');
  form.set('mask', new Blob([mask.bytes], { type: 'image/png' }), 'edit-area.png');
  form.set('prompt', promptFor(body.category, body.operation, body.innerTop, body.outerLength, body.bootcut));

  try {
    const upstream = await fetchImage('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(180_000),
    });
    if (!upstream.ok) {
      const error = upstream.status === 401 || upstream.status === 403
        ? 'OpenAI API 키와 이미지 모델 접근 권한을 확인해 주세요.'
        : upstream.status === 429
          ? 'OpenAI API 사용 한도 또는 결제 설정을 확인해 주세요.'
          : '착장 사진을 생성하지 못했어요. 다시 시도해 주세요.';
      return sendJson(response, 502, { error });
    }
    const image = (await upstream.json()).data?.[0]?.b64_json;
    if (typeof image !== 'string' || !image) return sendJson(response, 502, { error: '완성된 착장 사진을 받지 못했어요.' });
    return sendJson(response, 200, { image: `data:image/png;base64,${image}` });
  } catch {
    return sendJson(response, 502, { error: '이미지 서버에 연결하지 못했어요. 다시 시도해 주세요.' });
  }
}

const garmentModelUrl = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite';
function wardrobePhoto(value) {
  if (typeof value !== 'string') return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length > 4 * 1024 * 1024) return null;
  return { inlineData: { mimeType: match[1], data: match[2] } };
}

async function inspectWardrobeImage(prompt,photos,geminiKey,fetchImage) {
  const response=await fetchImage(`${garmentModelUrl}:generateContent`,{
    method:'POST',
    headers:{'content-type':'application/json','x-goog-api-key':geminiKey},
    body:JSON.stringify({
      contents:[{parts:[{text:prompt},...photos]}],
      generationConfig:{responseMimeType:'application/json'}
    }),
    signal:AbortSignal.timeout(20_000)
  });
  if(!response.ok)throw new Error(await geminiError(response));
  const result=await response.json();
  const parts=(result.candidates?.[0]?.content?.parts||[]).filter(part=>!part.thought);
  return JSON.parse(parts.map(part=>part.text||'').join(''));
}
async function verifyRightFacing(image,geminiKey,fetchImage){
  const result=await inspectWardrobeImage('Classify the garment viewpoint. Return JSON {"view":"right|left|front|unclear"}. Judge the garment only and ignore the hanger. Choose right only for a pronounced three-quarter profile: the near left side seam, left sleeve or left armhole is visible and dominant, the front panel is foreshortened toward image-right, and the far right strap, armhole or shoulder recedes. Return front for a broad frontal chest or two similarly visible straps, even when the hook or hem is tilted. If the side seam or foreshortening cannot be established, return unclear.',[{inlineData:image}],geminiKey,fetchImage);
  return result.view==='right';
}

async function wardrobeMedia(request, response, geminiKey, fetchImage) {
  if (!fromLocalPage(request)) return sendJson(response, 403, { error: 'WORN WELL 화면에서 다시 시도해 주세요.' });
  if (!geminiKey) return sendJson(response, 503, { error: '사진 분석 및 추가 이미지에는 Gemini 설정이 필요해요.' });
  const body = await readJson(request);
  const photos = Array.isArray(body?.photos) && body.photos.length <= 7 ? body.photos.map(wardrobePhoto) : [];
  const prompts = {
    classify: 'These photos describe a single clothing item. Ignore people and other styling. Return JSON only: {"name":"short Korean garment name with color","category":"top|bottom|shoes|hat|outer","color":"#rrggbb","mood":"minimal|street|classic|soft","warmth":1,"formal":0,"wet":0,"outerLength":"short|long|reference"}. For outerwear, short means waist or upper hip hem and long means knee-length or longer; use reference if uncertain. Classify length from the photo only, never infer length from the word coat. warmth 1 light through 3 warm, formal 0 casual through 2 formal, wet 1 only if visibly suitable for wet conditions. If item type cannot be determined, return {"category":null}.',
    hanger: 'Create a photorealistic isolated product cutout of the exact garment in the references hanging on a natural wooden hanger with a silver hook whose tip opens to the left. Camera is at 55 to 65 degrees from the garment front, looking at its left sleeve and a narrow glimpse of the front placket, which faces image-right. Show one shoulder and sleeve prominently; the far shoulder must recede and appear visibly narrower. For halter or sleeveless tops, show the near left armhole and side seam in profile, with a strongly foreshortened chest and the far strap receding. Do not use a straight-on or symmetric view. Use the references for garment details only, even if the reference photo is straight-on. Use clip hangers for pants and skirts. Show the entire piece, no person, no rail, no floor shadow, pure white background. Preserve exact colors, textures and details.',
    side: 'Show the same person and exact outfit as the first input, turned to a true 90-degree profile, full body on pure white. Preserve all clothing, hair, body proportions, shoes and scale. Use additional product photos only to recover the selected garment details.',
    back: 'Show the same person and exact outfit as the first input, turned 180 degrees to face away, full body on pure white. Preserve all clothing, hair, body proportions, shoes and scale. Use additional product photos only to recover the selected garment details.',
    replaceOuter: 'The first image is only a reference for the person and pose. Completely discard its entire old outer garment and all old suit lapels, cuffs, fabric panels and seams. The SECOND image is the only outer garment allowed. Use its specific silhouette, color, materials, full hem, collar and closures. For a hooded quilted puffer keep horizontal quilting, hood down, and the zipper and pockets as shown; never create a blended blazer or add suit lapels. Keep only the inner top, bottom and shoes referenced in the remaining images. Keep identity, pose, hands and head intact. Photoreal, front, full body, white studio.',
    removeOuter: 'Edit the first full-body front photo. Treat the FIRST photo only as the model, pose, and camera reference. Remove ALL upper-body clothing present in that photo, including any jacket, vest, sweater, shirt remnants, collars, and sleeves. The SECOND photo is the only permitted upper-body garment. Reconstruct that exact top, with its actual neckline, color, sleeves, and hem. Never blend or layer the first photo’s garments into it. If the second reference is a gray short-sleeve mock neck, the visible torso must be entirely gray with bare forearms; no ivory knit or vest. Do not add any outer layer. Preserve the face, pose, hair, body, shorts or trousers, shoes, full-body framing, and white background.',
    outfit: 'Create a full-body front view of the person in the FIRST photo, wearing every wardrobe item in the subsequent product photos. Keep the first photo’s exact facial anatomy, expression, skin texture, hair, proportions, pose and camera framing. Preserve the shape and spacing of the nose, philtrum, mouth and chin. Do not retouch or beautify the face. Preserve actual colors, materials, layers and shoe shapes from the references. Pure white studio. Wear only the referenced items: remove any clothing in the model photo that is not present in the product references. No additions.',
  };
  if (!Object.hasOwn(prompts, body?.operation)||!photos.length||photos.some(photo=>!photo)) {
    return sendJson(response, 400, { error: '옷 사진과 요청 종류를 확인해 주세요.' });
  }
  const shortSleeveOnly=body.operation==='outfit'&&body.shortSleeveOnly===true;
  const rebuilding=body.operation==='replaceOuter'&&body.outerReplacementFallback===true;
  const fallbackModel=rebuilding&&photos.length>=3?photos.pop():null;
  if(rebuilding&&!fallbackModel)return sendJson(response,400,{error:'다시 생성할 모델 사진이 필요해요.'});
  const classify=body.operation==='classify';
  const modelUrl=classify?garmentModelUrl:geminiModelUrl;
  const generate=(prompt,inputs=photos)=>fetchImage(`${modelUrl}:generateContent`, {
      method:'POST',
      headers:{'content-type':'application/json','x-goog-api-key':geminiKey},
      body:JSON.stringify({
        contents:[{parts:[{text:prompt},...inputs]}],
        generationConfig:classify?{responseMimeType:'application/json'}:{
          responseModalities:['IMAGE'],imageConfig:{aspectRatio:'2:3',imageSize:'1K'}
        }
      }),
      signal:AbortSignal.timeout(classify?20_000:180_000)
    });
  try {
    const prompt=prompts[body.operation]+(shortSleeveOnly
      ? ' The first photo is a model reference only. Completely remove its top and sleeves. The SECOND image is the only allowed upper-body garment. Match its neckline and short sleeves exactly, leaving both forearms bare. No sweater, vest, jacket or other layer.'
      : '');
    const upstream=await generate(prompt);
    if(!upstream.ok)return sendJson(response,502,{error:`${await geminiError(upstream)} (HTTP ${upstream.status})`});
    const result=await upstream.json();
    const parts=(result.candidates?.[0]?.content?.parts||[]).filter(part=>!part.thought);
    if(classify){
      const item=JSON.parse(parts.map(part=>part.text||'').join(''));
      if(!Object.hasOwn(editRules,item?.category))return sendJson(response,422,{error:'어떤 종류의 옷인지 확인해 주세요.'});
      return sendJson(response,200,{
        category:item.category,name:typeof item.name==='string'?item.name.trim().slice(0,30):'',
        color:/^#[0-9a-f]{6}$/i.test(item.color)?item.color:'#777777',
        mood:['minimal','street','classic','soft'].includes(item.mood)?item.mood:'minimal',
        warmth:[1,2,3].includes(item.warmth)?item.warmth:2,
        formal:[0,1,2].includes(item.formal)?item.formal:1,
        wet:item.wet===1?1:0,
        ...(item.category==='outer'&&['short','long'].includes(item.outerLength)?{outerLength:item.outerLength}:{})
      });
    }
    const findImage=parts=>parts.find(part=>!part.thought&&part.inlineData?.data&&/^image\/(?:png|jpeg|webp)$/.test(part.inlineData.mimeType))?.inlineData;
    let image=findImage(parts);
    if(body.operation==='hanger'&&image){
      if(!await verifyRightFacing(image,geminiKey,fetchImage)){
        const retry=await generate(prompts.hanger+' The previous image did not pass angle verification. Rotate the garment to a pronounced right-facing side view; the far sleeve, shoulder or strap must sit behind the visible near side seam and armhole, and the front panel must appear narrow.');
        if(!retry.ok)return sendJson(response,502,{error:`${await geminiError(retry)} (HTTP ${retry.status})`});
        const result=await retry.json();
        image=findImage(result.candidates?.[0]?.content?.parts||[]);
        if(!image||!await verifyRightFacing(image,geminiKey,fetchImage)){
          return sendJson(response,422,{error:'오른쪽을 향한 행거 사진을 아직 준비하지 못했어요.'});
        }
      }
    }
    if((shortSleeveOnly||['removeOuter','replaceOuter'].includes(body.operation))&&image){
      const reference=photos[1];
      if(!reference)return sendJson(response,400,{error:'적용할 옷 사진이 필요해요.'});
      const prompt=body.operation==='replaceOuter'
        ?'The first image is a generated outfit. The second image is the only allowed outer jacket. Compare visible product-defining details: silhouette, collar or hood, fabric, color, and closure type. Allow natural changes from drape, lighting, and wearing the garment open. Ordinary shirt collars or cuffs from an inner layer are allowed. Reject visible remnants of a different outer garment or a clear product mismatch. Return JSON {"matches":true} if the visible evidence supports the same jacket and no extra outerwear, otherwise {"matches":false}.'
        :'The first image is a generated outfit. The second image is the only allowed top. Return JSON {"matches":true} only if the upper body visibly wears exactly that top with matching neckline, sleeve length, color, and fabric and no extra vest, sweater, coat, collar, or layered fabric. If unclear or mismatched return {"matches":false}.';
      const matches=async(candidate,rebuild=false)=>{
        const instructions=prompt+(shortSleeveOnly?' Both forearms must be bare.':'')+
          (rebuild?' Also verify that the visible inner top, bottom, shoes and any accessories match the remaining product references, with no unreferenced garments.':'');
        const refs=rebuild?photos.slice(1):[reference];
        const check=await inspectWardrobeImage(instructions,[{inlineData:candidate},...refs],geminiKey,fetchImage);
        return check.matches===true;
      };
      if(!await matches(image)){
        if(!fallbackModel)return sendJson(response,422,{error:'다른 옷이 섞였거나 선택한 옷과 달라 사진을 적용하지 않았어요.'});
        const retry=await generate(prompts.outfit+' The SECOND image is the only outer garment. Wear just the product references, with the outer garment over the referenced inner top. Preserve its exact cut, color, fabric and closures. Ignore all clothing in the first image.',[fallbackModel,...photos.slice(1)]);
        if(!retry.ok)return sendJson(response,502,{error:`${await geminiError(retry)} (HTTP ${retry.status})`});
        const retryResult=await retry.json();
        image=findImage(retryResult.candidates?.[0]?.content?.parts||[]);
        if(!image||!await matches(image,true))return sendJson(response,422,{error:'선택한 옷으로 다시 만들었지만 착장이 달라 사진을 적용하지 않았어요.'});
      }
    }
    if(!image)return sendJson(response,502,{error:'완성된 이미지를 받지 못했어요.'});
    return sendJson(response,200,{
      image:`data:${image.mimeType};base64,${image.data}`,
      ...(body.operation==='hanger'?{rackFacing:'right'}:{})
    });
  }catch{
    return sendJson(response,502,{error:'사진을 처리하지 못했어요. 다시 시도해 주세요.'});
  }
}

export function createFittingServer({ apiKey = process.env.OPENAI_API_KEY, geminiKey = process.env.GEMINI_API_KEY?.trim(), fetchImage = fetch } = {}) {
  return createServer(async (request, response) => {
    const host = request.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
      return sendJson(response, 403, { error: '로컬 접속만 지원합니다.' });
    }
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      if (request.method === 'GET' && pathname === '/api/fitting/status') {
        return sendJson(response, 200, { configured: Boolean(geminiKey || apiKey), provider: geminiKey ? 'gemini' : apiKey ? 'openai' : null, wardrobeMedia: Boolean(geminiKey), outerRemoval: Boolean(geminiKey), verifiedOuterRemoval: Boolean(geminiKey), verifiedOuterReplacement: Boolean(geminiKey), outerReplacementFallback: Boolean(geminiKey), verifiedShortTop: Boolean(geminiKey), rackProfile: Boolean(geminiKey), rightFacingRack: Boolean(geminiKey), strictRackProfile: Boolean(geminiKey) });
      }
      if (request.method === 'POST' && pathname === '/api/wardrobe/media') {
        return await wardrobeMedia(request,response,geminiKey,fetchImage);
      }
      if (request.method === 'POST' && pathname === '/api/fitting/edit') {
        return await editImage(request, response, apiKey, geminiKey, fetchImage);
      }
      if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html' ||
          (pathname === '/assets/fitting-angles/catalog.js' ||
           /^\/assets\/(?:items\/)?[a-z0-9-]+\.png$/.test(pathname) ||
           /^\/assets\/(?:blue-denim|fitting-angles)\/[a-z0-9-]+\.webp$/.test(pathname)))) {
        const file = pathname === '/' ? 'index.html' : pathname.slice(1);
        const data = await readFile(new URL(file, import.meta.url));
        response.writeHead(200, { 'content-type': file.endsWith('.webp') ? 'image/webp' : file.endsWith('.png') ? 'image/png' : file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8' });
        return response.end(data);
      }
      return sendJson(response, 404, { error: '페이지를 찾을 수 없어요.' });
    } catch (error) {
      if (!response.headersSent) {
        return sendJson(response, error.code === 'ENOENT' ? 404 : 500, { error: '요청을 처리하지 못했어요.' });
      }
      response.end();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check-gemini')) {
    const error = await checkGemini(process.env.GEMINI_API_KEY?.trim());
    if (error) {
      console.error(error);
      process.exitCode = 1;
    } else console.log('Gemini 키 인증 및 이미지 모델 조회 성공');
  } else {
    const port = Number(process.env.ONDO_PORT || 8787);
    createFittingServer().listen(port, '127.0.0.1', () => {
      console.log(`온도 옷장 http://127.0.0.1:${port}`);
    });
  }
}
