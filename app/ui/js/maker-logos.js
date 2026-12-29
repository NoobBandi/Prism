// Logos of the makers of models and of the services that serve them (assets/makers), for those that are not in logos.js,
// and the rules that find one by a name: adapted from YunUI (https://github.com/YuhuanStudio/YunUI, Apache-2.0).
// Only makers and services in the models.dev catalogue or among Prism's presets are here. Where the pictures come from:
// THIRD_PARTY_NOTICES.md. Logos are trademarks of their owners and are shown only to identify a model or service.

/** Drawn with colours of their own. */
const COLOUR = new Set(`
  302ai ai2 aihubmix alibaba arcee azure bedrock byte_dance claude cloudflare cohere crusoe dbrx deepinfra deepseek
  empiriolabs fireworks gemini google greenpt huawei huggingface hunyuan kling ling meta microsoft minimax mistral
  modelscope morph muse nova novita nvidia perplexity poolside qiniu sakana sambanova snowflake stability stepfun
  submodel tencent together upstage venice vllm volcengine wandb zhipu
`.trim().split(/\s+/));
/** Drawn in one colour: the text's. */
const MONO = new Set(`
  abacus abliteratedllm adaption adzuki agentrouter agnesai aiand aimlapi ainetcafe aionlabs aipg aixy akiio
  alephalpha ambient amd anonrouter anthropic anyapi apiko augure auriko autarcho baai baseten berget blueclaw bothub
  bumo byteplus cedarllm cerebras cheapaimodel cheapesttoken cheapllm chutes claudinio cline cloudcode
  cloudferrosherlock commandcode coralbricks coze crossmodel daoxe dashscope digitalocean dinference dothoosh
  doubleword ebcloud edenai elevenlabs engy entrim evroc fastrouter fishaudio flexai flux fortytwo friendli frogbot
  gisoo github githubcopilot gitlab gmicloud gnani graphn grok groq happyhorse helicone hetzner hostinger humain ibm
  ideogram inception inceptron inference inferris infersia inferx infomaniak ionet iteracompute jalapeno jiekou
  joingonka jzstoken keln kenari kilocode kimchi kimi kitani klavo klokintegration korouter krea kuae kunavo kwaipilot
  liquid lithosai llmgateway llmtr lmstudio logits longcat lowrouter lucidquery lyceum lynkr meganova melious meragpt
  mergegateway mixlayer moark modal modeloracleai modular moneo moonshot nanogpt nebius neon neosmith neuralwatt
  oathbreaker obscurify ofox ollama openai openreason openrouter opper oracle outerlabs ovhcloud paraloncloud pendra
  perceptron poe powerspring primalabs primeintellect privatemodeai proxystacks qihangai qvac rayline recraft
  reflection refuseless reka relace requesty respan routingrun ruapi runinfra runway saladcloud sandbase sap sarvam
  saygm scaleway scxai sensenova silicon sokkan sparrowcodes stackit standardcompute steadyrouter steppingstone
  subconscious subq superbotgg synthetic synthorai teamorouter teapotrouter tensorx tenstorrent thegridai therouter
  thinkingmachines tinfoil toapis tokengo tokenharbor tokenify tokenlab tokenrouter tokenwatt topazlabs trustedrouter
  trustedtokens umansai uncensuredai unorouter vancine vercel verda vispark vivgrid voyage vultr wafer xpersona xxapi
  zai zenifra zenmux zerogpu zro
`.trim().split(/\s+/));

/** Newer brands, many with an ordinary word for a name ("oracle", "engy"): see `ENDING`. */
const MORE = new Set(`
  abliteratedllm adaption adzuki agentrouter aiand ainetcafe aipg aixy akiio ambient amd anonrouter anyapi apiko
  augure auriko autarcho berget blueclaw bothub bumo byteplus cedarllm cheapaimodel cheapesttoken cheapllm claudinio
  cloudcode cloudferrosherlock coralbricks crossmodel daoxe dinference doubleword ebcloud edenai engy entrim evroc
  fastrouter fortytwo frogbot gisoo gitlab gnani graphn hetzner humain inferris infersia inferx infomaniak
  iteracompute jalapeno jiekou joingonka jzstoken keln kenari kimchi kitani klavo klokintegration korouter kuae kunavo
  lithosai llmtr logits lowrouter lucidquery lyceum lynkr meganova melious meragpt mergegateway mixlayer moark
  modeloracleai modular moneo nanogpt neosmith neuralwatt oathbreaker obscurify ofox openreason opper oracle outerlabs
  paraloncloud pendra powerspring primalabs primeintellect privatemodeai proxystacks qihangai qvac rayline refuseless
  respan routingrun ruapi runinfra saladcloud sandbase sap sarvam saygm scaleway scxai sokkan sparrowcodes stackit
  standardcompute steadyrouter steppingstone subconscious subq superbotgg synthetic synthorai teamorouter teapotrouter
  tensorx tenstorrent thegridai therouter tinfoil toapis tokengo tokenharbor tokenify tokenlab tokenwatt trustedrouter
  trustedtokens umansai uncensuredai unorouter vancine verda vispark vivgrid vultr xpersona xxapi zenifra zerogpu zro
`.trim().split(/\s+/));
/** Known, but without a picture: named here so that they aren't taken for somebody else. */
const NONE = new Set(`
  step mimo huaweicloud gemma doubao airouter
`.trim().split(/\s+/));

// "name:picture", or the name alone where the picture is called the same.
const table = (text) => new Map(text.trim().split(/\s+/).map((x) => [x.split(':')[0], x.split(':').at(-1)]));
/** Other names of those. */
const MORE_NAMES = table(`
  adzukiai:adzuki ai:aiand aipowergrid:aipg amdtokenfactory:amd amdtokenlab:amd bergetai:berget bumorouter:bumo
  byteplusmodelark:byteplus cheapllmshop:cheapllm cloudcodeone:cloudcode gnaniai:gnani humainai:humain
  jalapenocloud:jalapeno jiekouai:jiekou kimchiinference:kimchi klavoai:klavo klokintegrationse:klokintegration
  kuaecloudcodingplan:kuae moorethreads:kuae oathbreakerai:oathbreaker obscurifyai:obscurify oci:oracle
  ocigenerativeai:oracle oraclecloud:oracle prime:primeintellect primeinference:primeintellect
  privatemode:privatemodeai proxystacksrelay:proxystacks qihang:qihangai saladcloudaigateway:saladcloud sapaicore:sap
  sarvamai:sarvam sokkanrouter:sokkan subquadratic:subq superbot:superbotgg umansaicodingplan:umansai
`);
/** Services. These names also count inside a longer one ("Mistral (EU)"). */
const SERVICES = table(`
  302ai abacus aidcai:alibaba aihubmix alibaba:dashscope allenai:ai2 amazonnova:nova anthropic athmaas:alibaba azure
  azureopenai:azure bailing:ling bedrock cerebras cloudflare cohere compvis:stability dashscope databricks:dbrx
  deepseek distilbert:huggingface efficientlargemodel:nvidia fireworks gemini github google grok groq helicone
  hostinger huggingface huggingfacetb:huggingface inclusionai:ling kilo:kilocode kwaipilot liquidai:liquid lmstudio
  longcat minimax mistral modal modelscope moonshot neon nvidia ollama openai openrouter ovh:ovhcloud ovhcloud
  perplexity qiniu qwen:dashscope requesty silicon siliconflow:silicon stabilityai:stability thinkingmachines together
  tokenrouter vllm volcengine watsonx:ibm wizardlmteam:microsoft xai:grok zai zhipu
`);
/** The same for who makes a model. */
const MAKERS = table(`
  alibaba:dashscope anthropic bytedance:byte_dance claude cohere dbrx deepseek flux gemini google huggingface hunyuan
  ibm ideogram inclusionai:ling ling microsoft minimax mistral moonshot nvidia openai stability tencent thudm:zhipu
  upstage volcengine xai:grok zai zaiorg:zai zhipu qwen meta:llama
`);

// A word of its own: "k3" is not in "k3s".
const word = (names) => new RegExp(`(?<![a-z0-9])(?:${names})(?![a-z])`);

// The first match in a model's name decides: "deepseek-r1-distill-qwen" is DeepSeek's. An `inside` line names the maker
// of a model built on another's, and wins wherever it stands.
const MODELS = [
  [/nemotron/, 'nvidia', 'inside'],
  [word('bge'), 'baai', 'inside'],
  [/text-embedding-(?:0|gecko)|embeddinggemma/, 'gemini', 'inside'],
  [/claude|anthropic/, 'claude'],
  [word('(?:opus|sonnet|haiku|fable)-?\\d'), 'claude'],
  [/gemini|nano-?banana/, 'gemini'],
  [word('veo|imagen|lyria'), 'gemini'],
  [/gemma/, 'gemma'],
  [/gpt|openai|davinci|text-embedding|dall-?e|whisper|codex/, 'openai'],
  [word('o[134](?!\\d)'), 'openai'],
  [/glm|zhipu|z\.?ai(?![a-z])/, 'zai'],
  [/qwen|qwq|qvq|dashscope|alibaba|tongyi|z-?image/, 'qwen'],
  [/bytedance|byte-dance|depth-anything|seedream|seedance|seed-/, 'bytedance'],
  [/deepseek/, 'deepseek'],
  [word('muse'), 'muse'],
  [/llama|meta-/, 'meta'],
  [/mistral|mixtral|codestral|pixtral|magistral|ministral|devstral|voxtral|leanstral/, 'mistral'],
  [/grok(?!k)|(?<![a-z]|[a-z]-)x-?ai(?![a-z])/, 'xai'],
  [/moonshot|kimi/, 'moonshot'],
  // K2 Horizon and K2 Think are not Kimi, and k2-fsa is a speech toolkit
  [word('k[23](?!\\d|-(?:fsa|horizon|think(?!ing)))'), 'moonshot'],
  [/doubao/, 'doubao'],
  [word('hy-?(?:\\d|mt|image|video|flash)'), 'hunyuan'],
  [word('command'), 'cohere'],
  [word('phi-?\\d'), 'microsoft'],
  [/nvidia/, 'nvidia'],
  [/granite/, 'ibm'],
  [/amazon|(?<![a-z])nova-(?:\d|lite|pro|micro|premier|sonic|canvas|reel|omni|act)/, 'nova'],
  [/inkling|thinking-?machines/, 'thinkingmachines'],
  [/(?:^|[/\s])sonar(?![a-z])/, 'perplexity'],
  [word('solar'), 'upstage'],
  [word('mercury'), 'inception'],
  [word('fugu'), 'sakana'],
  [word('aion'), 'aionlabs'],
  [word('intellect'), 'primeintellect'],
  [/stable-?(?:diffusion|audio|video|cascade)|sdxl/, 'stability'],
  [/wizard-?(?:lm|coder|math)|florence-|vibevoice/, 'microsoft'],
  [word('mai-(?:\\d|code|image|voice|ds)[a-z]*'), 'microsoft'],
  [/aya-(?:expanse|vision|\d)|c4ai/, 'cohere'],
  [/sarvam/, 'sarvam'],
  [/kat-(?:coder|dev)/, 'kwaipilot'],
  [/subq-/, 'subq'],
  [word('laguna'), 'poolside'],
  [word('trinity-(?:large|mini|nano)[a-z]*'), 'arcee'],
  [word('agnes-?\\d'), 'agnesai'],
  [word('allam|humain'), 'humain'],
];

/** Accounts that hold copies of other makers' models. */
const REHOSTER = /^(?:mlx-community|onnx-community|ggml-org|unsloth|collections|spaces|datasets)$/;
/** What may stand after the name of a brand in `MORE`: "Hetzner Cloud", not "Box Office". */
const ENDING = /^(?:ai|api|apis|cloud|labs?|inc|platform|gateway|router|inference|models?|coding|token|plan|pro|team|org|research|global|intl|cn|eu|us|sg|\d+)$/;
/** What may stand after a short name in the same word: "mistralai", not Intel in "intelligence". */
const TAIL = /^(?:\d.*|ai|lm|labs?|hq|org|inc|cloud|research|team|api|vl|coder|chat|math)?$/;

const plain = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** The picture for the longest name in `names` that begins at a word of `text`. */
function inside(text, names) {
  const parts = text.match(/[a-z]+|\d+/g) || [];
  const runs = parts.flatMap((_, i) => [1, 2, 3, 4].map((n) => parts.slice(i, i + n).join('')));
  let best = '';
  for (const key of names.keys()) {
    if (key.length < 3 || key.length <= best.length) continue;
    if (runs.some((run) => run.startsWith(key) && (key.length > 6 || TAIL.test(run.slice(key.length))))) best = key;
  }
  return names.get(best) || '';
}

const exact = (key) => SERVICES.get(key) || (!MORE.has(key) && (COLOUR.has(key) || MONO.has(key) || NONE.has(key)) ? key : '');
const more = (key) => (MORE.has(key) ? key : MORE_NAMES.get(key) || '');

function ofService(name) {
  const text = String(name || '').toLowerCase();
  const key = plain(text);
  if (exact(key)) return exact(key);
  // A plan, a region or a product after the brand: "tencent-token-plan".
  const parts = text.split(/[^a-z0-9]+/).filter(Boolean);
  const brands = parts.map((_, i) => parts.slice(0, i).join('')).slice(1).reverse();
  for (const brand of brands) if (brand.length >= 4 && exact(brand)) return exact(brand);
  if (more(key)) return more(key);
  for (let n = parts.length - 1; n > 0 && ENDING.test(parts[n]); n--) {
    const slug = more(parts.slice(0, n).join(''));
    if (slug) return slug;
  }
  return inside(text, SERVICES);
}

function ofModel(id) {
  const name = String(id || '').toLowerCase();
  const first = (text) => {
    let found = null;
    for (const [pattern, maker, where] of MODELS) {
      const at = pattern.exec(text)?.index;
      if (at === undefined) continue;
      if (where) return maker;
      if (!found || at < found.at) found = { at, maker };
    }
    return found?.maker || '';
  };
  // The model's own name counts before the path in front of it.
  const path = name.split('/').filter(Boolean);
  const own = path.at(-1) || '';
  const maker = first(own) || first(name) || own;
  const slug = MAKERS.get(plain(maker)) || inside(maker, MAKERS) || ofService(maker);
  if (slug) return slug;
  const owner = path.at(-2) || '';
  return REHOSTER.test(owner) ? '' : ofService(owner);
}

const known = new Map();

/** The logo for the first of `names` that has one, as markup; '' when nobody is known. `kind`: `model`, `service`, or
 *  `server` (a program of one's own: by its exact name only, never by a model family in it). */
export function makerLogo(kind, names, size) {
  for (const name of names) {
    if (!name) continue;
    const key = `${kind} ${name}`;
    if (!known.has(key)) known.set(key, kind === 'model' ? ofModel(name) : kind === 'server' ? exact(plain(name)) : ofService(name));
    const slug = known.get(key);
    const src = `assets/makers/${slug}.svg`;
    if (COLOUR.has(slug)) return `<img class="pr-logo" src="${src}" width="${size}" height="${size}" alt="" draggable="false" decoding="async" data-maker="${slug}">`;
    if (MONO.has(slug)) return `<span class="pr-logo" data-mono="true" aria-hidden="true" data-maker="${slug}" style="width:${size}px;height:${size}px;background:currentColor;-webkit-mask:url(${src}) center/contain no-repeat;mask:url(${src}) center/contain no-repeat"></span>`;
  }
  return '';
}
