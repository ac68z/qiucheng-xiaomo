# -*- coding: utf-8 -*-
"""把中文画图提示词转成英文：常用的二次元词本地词典直接翻成 tag，剩下的整句丢给 MyMemory 翻译"""
import re, json, os, gzip, urllib.request, urllib.parse

DICT = {
    # 画质
    "杰作": "masterpiece", "大师作品": "masterpiece", "最高画质": "best quality", "高质量": "high quality",
    "高画质": "high quality", "超清": "absurdres", "高清": "absurdres", "细节": "detailed",
    # 人数
    "一个女孩": "1girl", "一个少女": "1girl", "少女": "1girl", "女孩": "1girl", "女生": "1girl",
    "女人": "woman", "女性": "female", "一个男孩": "1boy", "男孩": "1boy", "男人": "man",
    "两个女孩": "2girls", "两个人": "2people", "单人": "solo",
    # 裸体相关
    "裸体": "nude", "全裸": "completely nude", "裸": "nude", "赤裸": "nude", "一丝不挂": "nude",
    "没穿衣服": "nude", "光着": "nude", "裸上身": "topless", "露点": "nipples", "乳头": "nipples",
    "裸足": "barefoot", "赤脚": "barefoot", "没穿内裤": "no panties", "没穿内衣": "no bra",
    # 头发
    "白发": "white hair", "黑发": "black hair", "金发": "blonde hair", "红发": "red hair",
    "蓝发": "blue hair", "粉发": "pink hair", "紫发": "purple hair", "棕发": "brown hair",
    "银发": "silver hair", "灰发": "grey hair", "绿发": "green hair", "橙发": "orange hair",
    "长发": "long hair", "短发": "short hair", "双马尾": "twintails", "马尾": "ponytail",
    "卷发": "curly hair", "直发": "straight hair", "辫子": "braid", "呆毛": "ahoge", "刘海": "bangs",
    # 眼睛
    "红眼": "red eyes", "蓝眼": "blue eyes", "绿眼": "green eyes", "金眼": "yellow eyes",
    "紫眼": "purple eyes", "黑眼": "black eyes", "异色瞳": "heterochromia",
    "闭眼": "closed eyes", "睁眼": "open eyes", "大眼睛": "big eyes",
    # 表情
    "微笑": "smile", "笑": "smile", "大笑": "laughing", "害羞": "blushing", "脸红": "blushing",
    "生气": "angry", "哭": "crying", "流泪": "tears", "惊讶": "surprised", "面无表情": "expressionless",
    "眨眼": "wink", "吐舌": "tongue out", "张嘴": "open mouth", "闭嘴": "closed mouth",
    # 衣服
    "校服": "school uniform", "水手服": "serafuku", "女仆装": "maid", "女仆": "maid",
    "和服": "kimono", "旗袍": "china dress", "连衣裙": "dress", "白裙": "white dress",
    "白大褂": "white coat", "白衬衫": "white shirt", "衬衫": "shirt", "裙子": "skirt",
    "短裙": "short skirt", "百褶裙": "pleated skirt", "牛仔裤": "jeans", "外套": "jacket",
    "军装": "military uniform", "制服": "uniform", "白色制服": "white uniform", "西装": "suit",
    "领带": "necktie", "红领带": "red necktie", "丝带": "ribbon", "蝴蝶结": "bow",
    "帽子": "hat", "草帽": "straw hat", "贝雷帽": "beret", "兜帽": "hood", "眼镜": "glasses",
    "墨镜": "sunglasses", "手套": "gloves", "长靴": "boots", "靴子": "boots",
    "高跟鞋": "high heels", "过膝袜": "thighhighs", "黑丝": "black pantyhose", "丝袜": "pantyhose",
    "围巾": "scarf", "项链": "necklace", "耳环": "earrings", "皇冠": "crown", "王冠": "crown",
    "头饰": "hair ornament", "发卡": "hair ornament", "发带": "hairband", "披风": "cape",
    "盔甲": "armor", "铠甲": "armor", "泳装": "swimsuit", "比基尼": "bikini", "睡衣": "pajamas",
    "内衣": "underwear", "胸罩": "bra", "内裤": "panties",
    # 姿势
    "站立": "standing", "站着": "standing", "坐着": "sitting", "躺着": "lying", "趴着": "on stomach",
    "跪着": "kneeling", "蹲着": "squatting", "走路": "walking", "跑步": "running", "跳": "jumping",
    "回头": "looking back", "看镜头": "looking at viewer", "看着观众": "looking at viewer",
    "侧脸": "profile", "侧身": "from side", "背影": "from behind", "正面": "front view",
    "举手": "raising hand", "比耶": "peace sign", "抱臂": "crossed arms", "叉腰": "hands on hips",
    "拥抱": "hug", "抱着": "holding", "坐着": "sitting", "站在": "standing",
    # 生物/幻想
    "猫耳": "cat ears", "猫娘": "catgirl", "兽耳": "animal ears", "兔耳": "rabbit ears",
    "狐耳": "fox ears", "狐狸": "fox", "猫": "cat", "狗": "dog", "尾巴": "tail", "翅膀": "wings",
    "天使": "angel", "恶魔": "demon", "精灵": "elf", "龙": "dragon", "小精灵": "fairy",
    # 场景
    "樱花": "cherry blossoms", "樱花树": "cherry tree", "树": "tree", "花": "flower",
    "花海": "flower field", "草地": "grass", "森林": "forest", "海边": "beach", "大海": "ocean",
    "山": "mountain", "天空": "sky", "蓝天": "blue sky", "云": "clouds", "夜晚": "night",
    "夜空": "night sky", "星星": "stars", "星空": "starry sky", "月亮": "moon", "满月": "full moon",
    "太阳": "sun", "夕阳": "sunset", "日落": "sunset", "日出": "sunrise", "雨": "rain",
    "雪": "snow", "下雪": "snowing", "城市": "city", "街道": "street", "教室": "classroom",
    "卧室": "bedroom", "床": "bed", "图书馆": "library", "咖啡店": "cafe", "教堂": "church",
    "城堡": "castle", "花园": "garden", "公园": "park", "桥": "bridge", "河": "river",
    "湖": "lake", "室内": "indoors", "室外": "outdoors", "窗边": "window", "窗台": "windowsill",
    "天台": "rooftop", "楼梯": "stairs", "舞台": "stage", "简单的背景": "simple background",
    "白色背景": "white background", "黑色背景": "black background",
    # 其他
    "动态": "dynamic", "阳光": "sunlight", "月光": "moonlight", "光晕": "glow",
    "逆光": "backlighting", "柔光": "soft lighting", "霓虹灯": "neon lights", "火焰": "fire",
    "魔法": "magic", "水": "water", "冰": "ice", "血": "blood", "武器": "weapon",
    "剑": "sword", "刀": "katana", "枪": "gun", "法杖": "staff", "盾": "shield", "书": "book",
    "咖啡": "coffee", "蛋糕": "cake", "苹果": "apple", "伞": "umbrella", "雨伞": "umbrella",
    "气球": "balloon", "花束": "bouquet", "耳机": "headphones", "手机": "phone",
    # 画风
    "平瘦": "petite, thin, slim body, slender, flat chest",
    "厚涂": "thick painting, impasto, expressive brushstrokes",
    "平涂": "flat color, cel shading",
    "赛璐璐": "cel shading, anime style",
    "水彩": "watercolor",
    "油画": "oil painting",
    "素描": "sketch",
    "像素": "pixel art",
    "动漫": "anime style",
    "二次元": "anime style",
    "日系": "anime style",
    "写实": "realistic, photorealistic",
    "柔和清透": "soft shading, delicate lineart",
    "柔光": "soft lighting",
    "柔和": "soft",
    # 常见负向
    "低画质": "lowres", "模糊": "blurry", "水印": "watermark", "文字": "text", "签名": "signature",
}

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120 Safari/537.36"


def has_cjk(s):
    return any('\u4e00' <= c <= '\u9fff' for c in s)


def _mymemory(text, langpair="zh-CN|en", timeout=20):
    if not text.strip():
        return ""
    q = urllib.parse.quote(text[:450], safe="")
    url = "https://api.mymemory.translated.net/get?q=%s&langpair=%s" % (q, langpair)
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        data = json.loads(urllib.request.urlopen(req, timeout=timeout).read().decode("utf-8", "ignore"))
        t = (data.get("responseData") or {}).get("translatedText") or ""
        return t.strip()
    except Exception:
        return ""


_CEDICT = None


def _load_cedict():
    global _CEDICT
    if _CEDICT is not None:
        return _CEDICT
    d = {}
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cedict_1_0_ts_utf-8_mdbg.txt.gz")
    try:
        if os.path.exists(p):
            with gzip.open(p, "rt", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if line.startswith("#"):
                        continue
                    parts = line.split("/")
                    if len(parts) < 3:
                        continue
                    head = parts[0].strip().split(" ")
                    if len(head) < 2:
                        continue
                    simp = head[1]
                    eng = parts[1].strip().split(";")[0].strip()
                    if simp and (simp not in d or len(eng) < len(d[simp])):
                        d[simp] = eng
    except Exception:
        pass
    _CEDICT = d
    return d


def cedict_text(text):
    d = _load_cedict()
    if not d:
        return ""
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if not ('\u4e00' <= c <= '\u9fff'):
            if c not in "，,。.！!？?、；; ":
                out.append(c)
            i += 1
            continue
        found = None
        for L in range(min(6, n - i), 0, -1):
            if text[i:i + L] in d:
                found = text[i:i + L]
                break
        if found:
            out.append(d[found])
            i += len(found)
        else:
            i += 1
    return ", ".join(x.strip() for x in out if x.strip())


def back(text):
    """英文提示词 → 中文（只是给人看的，不改画图用的英文）"""
    text = (text or "").strip()
    if not text or has_cjk(text):
        return text
    r = _mymemory(text, "en|zh-CN")
    return r or text


def translate(text):
    """中文提示词 → 英文提示词。返回 (英文, 说明)"""
    text = (text or "").strip()
    if not text:
        return text, ""
    if not has_cjk(text):
        return text, "本来就是英文"
    segs = [s.strip() for s in re.split(r"[，,、；;\n]+", text) if s.strip()]
    out, rest = [], []
    for s in segs:
        key = s.replace(" ", "")
        if key in DICT:
            out.append(DICT[key])
        elif not has_cjk(s):
            out.append(s)
        else:
            rest.append(s)
    if rest:
        joined = "，".join(rest)
        en = _mymemory(joined)
        if en:
            for part in re.split(r"[，,]\s*", en):
                part = part.strip().rstrip(".")
                if part:
                    out.append(part.lower())
        else:
            en2 = cedict_text(joined)
            if en2:
                out.append(en2)
            else:
                return text, "翻译服务连不上，中文原样留着"
    res = ", ".join(out)
    return res, ""
