import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const width = 1024;
const height = 1536;
const geminiModelUrl = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image';
const maxBody = 20 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

const editRules = {
  top: 'Replace only the inner top. Keep any existing open jacket, coat or other outer layer intact. Preserve the face, hair, hands, bottoms and footwear.',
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

function promptFor(category, operation, innerTop) {
  const outerInstruction = operation === 'add'
    ? 'Add the selected jacket over the current outfit and wear it open. Do not replace the existing inner top.'
    : 'Replace just the existing outer garment with the selected outer garment.';
  return [
    'A precise, photorealistic single-garment edit of image 1. Image 1 is the source for the person, pose, framing, background and all garments that are staying.',
    'Image 2 is a reference for the one new garment only. Match its color, pattern, material, silhouette and visible details. Render it with believable seams, shadows and drape.',
    editRules[category],
    category==='top'&&innerTop===true?'Remove the old inner garment in full, including its collar, neckline, placket, visible cuffs, and hem. The selected top must be the only garment under the jacket. If the replacement is a lace-trim V-neck knit, show its complete V neckline and natural skin above it with no old collar or undershirt. Preserve the jacket and lapels.':'',
    category === 'outer' ? outerInstruction : '',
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
          { text: promptFor(body.category, body.operation, body.innerTop).replace('Edit only where the mask is transparent.', "Edit only the selected item’s region. Keep the face and all other garments unchanged.") },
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
  form.set('prompt', promptFor(body.category, body.operation, body.innerTop));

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

async function wardrobeMedia(request, response, geminiKey, fetchImage) {
  if (!fromLocalPage(request)) return sendJson(response, 403, { error: 'WORN WELL 화면에서 다시 시도해 주세요.' });
  if (!geminiKey) return sendJson(response, 503, { error: '사진 분석 및 추가 이미지에는 Gemini 설정이 필요해요.' });
  const body = await readJson(request);
  const photos = Array.isArray(body?.photos) && body.photos.length <= 7 ? body.photos.map(wardrobePhoto) : [];
  const prompts = {
    classify: 'These photos describe a single clothing item. Ignore people and other styling. Return JSON only: {"name":"short Korean garment name with color","category":"top|bottom|shoes|hat|outer","color":"#rrggbb","mood":"minimal|street|classic|soft","warmth":1,"formal":0,"wet":0}. warmth 1 light through 3 warm, formal 0 casual through 2 formal, wet 1 only if visibly suitable for wet conditions. If item type cannot be determined, return {"category":null}.',
    hanger: 'Create a photorealistic isolated product cutout of the exact garment in the references hanging at a strong three-quarter side angle on a natural wooden hanger with a silver hook. Use clip hangers for pants and skirts. Show the entire piece, no person, no rail, no floor shadow, pure white background. Preserve exact colors, textures and details.',
    side: 'Show the same person and exact outfit as the first input, turned to a true 90-degree profile, full body on pure white. Preserve all clothing, hair, body proportions, shoes and scale. Use additional product photos only to recover the selected garment details.',
    back: 'Show the same person and exact outfit as the first input, turned 180 degrees to face away, full body on pure white. Preserve all clothing, hair, body proportions, shoes and scale. Use additional product photos only to recover the selected garment details.',
    removeOuter: 'Edit the first full-body front photo. Remove only the outermost jacket or coat and use the subsequent wardrobe photos to faithfully reveal and reconstruct the exact inner top. Do not add any outer layer. Preserve the face, pose, hair, body, shorts or trousers, shoes, full-body framing, and white background.',
    outfit: 'Create a full-body front view of the person in the FIRST photo, wearing every wardrobe item in the subsequent product photos. Keep identity, face, hair, body proportions, pose and camera framing. Preserve actual colors, materials, layers and shoe shapes from the references. Pure white studio. Wear only the referenced items: remove any clothing in the model photo that is not present in the product references. No additions.',
  };
  if (!Object.hasOwn(prompts, body?.operation)||!photos.length||photos.some(photo=>!photo)) {
    return sendJson(response, 400, { error: '옷 사진과 요청 종류를 확인해 주세요.' });
  }
  const classify=body.operation==='classify';
  const modelUrl=classify?garmentModelUrl:geminiModelUrl;
  try {
    const upstream=await fetchImage(`${modelUrl}:generateContent`, {
      method:'POST',
      headers:{'content-type':'application/json','x-goog-api-key':geminiKey},
      body:JSON.stringify({
        contents:[{parts:[{text:prompts[body.operation]},...photos]}],
        generationConfig:classify?{responseMimeType:'application/json'}:{
          responseModalities:['IMAGE'],imageConfig:{aspectRatio:'2:3',imageSize:'1K'}
        }
      }),
      signal:AbortSignal.timeout(classify?20_000:180_000)
    });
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
        wet:item.wet===1?1:0
      });
    }
    const image=parts.find(part=>part.inlineData?.data&&/^image\/(?:png|jpeg|webp)$/.test(part.inlineData.mimeType))?.inlineData;
    if(!image)return sendJson(response,502,{error:'완성된 이미지를 받지 못했어요.'});
    return sendJson(response,200,{image:`data:${image.mimeType};base64,${image.data}`});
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
        return sendJson(response, 200, { configured: Boolean(geminiKey || apiKey), provider: geminiKey ? 'gemini' : apiKey ? 'openai' : null, wardrobeMedia: Boolean(geminiKey), outerRemoval: Boolean(geminiKey) });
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
