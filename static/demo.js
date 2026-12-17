// MueKru public visitor demo. There is no server here: this file answers the
// app's /api calls from a saved snapshot, keeps the screen, step, language and
// ticks in this browser only, and refuses everything else. No footage, no hand
// data, nothing is saved anywhere.
(() => {
  "use strict";
  const SNAP = {"state": {"epoch": "b0d5ccbe", "state": {"run_id": "20261216-174730-d1cb", "version": 201, "screen": 1, "step": 1, "ticks": [], "language": "th", "consent_live": {"lesson": true, "robot": false}, "saved_run_loaded": false, "ticks_version": "657c95fbe2cc"}, "robot_open": false, "reason": "Public demo: his hand data is not included here.", "robot_no_simulated": false, "robots_always_open": false, "pass_used": null, "run_pass": null, "pass_stale": false, "steps_version": "657c95fbe2cc", "taught_count": 0, "mode": "rehearsal", "simulated": false, "simulated_reason": null, "consent_missing": ["Teach people not asked", "Robot labs not asked", "Name and face not asked", "Who asked him", "Signed in his own language"], "saved_run_available": false, "saved_run_current": false, "labels_consent": {"lesson": false, "robot": false, "confirmed": false}, "draft_source": "ai", "steps_total": 5, "steps_all": 5, "stage": null, "labels_mtime": 1797508015.581176, "hands_mtime": 1797508015.5820518, "hands3d_mtime": 1797508015.6031303, "robot_mtime": 1797508015.6057022, "hands_cutout": {"mtime": 1797487330.3312192, "version": "1a28298041b1f4f1a", "m_per_px": 0.001, "steps": [{"start": 0.0, "end": 22.0, "box": [389, 286, 962, 548]}, {"start": 22.0, "end": 45.0, "box": [328, 266, 997, 565]}, {"start": 45.0, "end": 52.0, "box": [258, 176, 982, 612]}, {"start": 52.0, "end": 55.5, "box": [469, 235, 814, 553]}, {"start": 55.5, "end": 60.0, "box": [412, 212, 892, 592]}]}, "voices": {"th": false, "my": true, "km": false, "lo": false, "vi": false, "zh": false, "en": false}, "languages": [{"code": "th", "name": "Thai", "native": "ไทย", "tag": "th", "script_font": "'Bai Jamjuree', sans-serif", "voice": false, "written": 5, "checked": 0, "recorded": 0, "recorded_steps": [], "total": 5, "draft": true}, {"code": "my", "name": "Burmese", "native": "မြန်မာ", "tag": "my", "script_font": "'Noto Sans Myanmar', 'Myanmar Sangam MN', 'Bai Jamjuree', sans-serif", "voice": true, "written": 5, "checked": 0, "recorded": 5, "recorded_steps": [1, 2, 3, 4, 5], "total": 5, "draft": true}, {"code": "km", "name": "Khmer", "native": "ខ្មែរ", "tag": "km", "script_font": "'Bai Jamjuree', 'Noto Sans Khmer', 'Khmer Sangam MN', sans-serif", "voice": false, "written": 5, "checked": 0, "recorded": 0, "recorded_steps": [], "total": 5, "draft": true}, {"code": "lo", "name": "Lao", "native": "ລາວ", "tag": "lo", "script_font": "'Bai Jamjuree', 'Noto Sans Lao', 'Lao Sangam MN', sans-serif", "voice": false, "written": 5, "checked": 0, "recorded": 0, "recorded_steps": [], "total": 5, "draft": true}, {"code": "vi", "name": "Vietnamese", "native": "Tiếng Việt", "tag": "vi", "script_font": "'Bai Jamjuree', sans-serif", "voice": false, "written": 5, "checked": 0, "recorded": 0, "recorded_steps": [], "total": 5, "draft": true}, {"code": "zh", "name": "Chinese", "native": "中文", "tag": "zh-Hans", "script_font": "'Bai Jamjuree', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif", "voice": false, "written": 5, "checked": 0, "recorded": 0, "recorded_steps": [], "total": 5, "draft": true}, {"code": "en", "name": "English", "native": "English", "tag": "en", "script_font": "'Bai Jamjuree', sans-serif", "voice": false, "written": 5, "checked": 0, "recorded": 0, "recorded_steps": [], "total": 5, "draft": true}], "lesson_open": true, "lesson_reason": "Open for teaching people.", "content_open": true, "content_reason": "Open for teaching people.", "permission_log": [], "coach": {"enabled": false, "ready": false, "why_not": "Not in the public demo."}, "tap": {"enabled": false}, "active_recording": {"id": "original", "is_original": true, "title": "Switch housing assembly"}, "clip_version": "1a27eb9822c2a5b9eb", "poster_version": "1a27eb982b820797", "reaction_version": null, "media": {"clip": true, "poster": true, "reaction": false}}, "labels": {"skill": "switch_block_contact_assembly", "title_en": "Assemble contacts and cover on a black switch block", "draft_source": "ai", "draft_note": "Drafted by AI from the recording. A person reviews every step. Translations stay draft until a native speaker checks them.", "clip": {"file": "media/clip.mp4", "duration_s": 60.0}, "source": {"owner": "", "ownership_confirmed": true}, "consent": {"lesson": false, "robot": false, "confirmed": false, "ai": true, "face": false, "note": "Not complete yet. Set from his signed answers in Add a recording."}, "worker": {"display": "hands_only", "name": "", "share_pct": null, "share_note": "Mockup. Not decided yet."}, "steps": [{"id": 1, "start": 0.0, "end": 22.0, "en": "Use tweezers to set brass contacts into the black body.", "check": "Each slot has a brass contact sitting straight, not loose.", "check_th": "ทุกช่องมีหน้าสัมผัสทองเหลืองวางตรง ไม่หลวม", "th": "ใช้แหนบใส่หน้าสัมผัสทองเหลืองเข้าในตัวเรือนสีดำ", "my": "ညှပ်ဖြင့် ကြေးဝါအဆက်များကို အနက်ရောင်ကိုယ်ထည်ထဲ ထည့်ပါ", "km": "ប្រើដង្កៀប ដាក់បន្ទះលង្ហិនចូលក្នុងតួខ្មៅ", "lo": "ໃຊ້ແໜບ ໃສ່ໜ້າສຳຜັດທອງເຫຼືອງເຂົ້າໃນຕົວເຄື່ອງສີດຳ", "vi": "Dùng nhíp gắn tiếp điểm đồng thau vào thân màu đen.", "zh": "用镊子把黄铜触片装进黑色外壳。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 2, "start": 22.0, "end": 45.0, "en": "Turn the body, fix bent contacts with tweezers and green pliers.", "check": "All contacts and pins are straight and seated on every side.", "check_th": "หน้าสัมผัสและขาทุกอันตรง เข้าที่ครบทุกด้าน", "th": "หมุนตัวเรือน จัดหน้าสัมผัสที่งอด้วยแหนบและคีมด้ามเขียว", "my": "ကိုယ်ထည်ကိုလှည့်ပြီး ကွေးနေသောအဆက်များကို ညှပ်နှင့် အစိမ်းရောင်ပလာယာဖြင့် ပြင်ပါ", "km": "បង្វិលតួ កែបន្ទះលង្ហិនដែលកោង ដោយដង្កៀប និងដង្កាប់ដៃបៃតង", "lo": "ໝຸນຕົວເຄື່ອງ ແກ້ໜ້າສຳຜັດທີ່ງໍ ດ້ວຍແໜບ ແລະ ຄີມດ້າມຂຽວ", "vi": "Xoay thân, chỉnh tiếp điểm cong bằng nhíp và kìm cán xanh.", "zh": "转动外壳，用镊子和绿柄钳子把弯的触片弄正。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 3, "start": 45.0, "end": 52.0, "en": "Place a black cover plate on the body and press it down.", "check": "Cover plate lies flat and the pins stick out through its holes.", "check_th": "แผ่นปิดวางเรียบ ขาโผล่ออกตามรู", "th": "วางแผ่นปิดสีดำบนตัวเรือน แล้วกดให้แน่น", "my": "အနက်ရောင်အဖုံးပြားကို ကိုယ်ထည်ပေါ်တင်ပြီး ဖိချပါ", "km": "ដាក់បន្ទះគម្របខ្មៅលើតួ ហើយសង្កត់ចុះ", "lo": "ວາງແຜ່ນປິດສີດຳໃສ່ຕົວເຄື່ອງ ແລ້ວກົດລົງ", "vi": "Đặt tấm nắp đen lên thân rồi ấn xuống.", "zh": "把黑色盖板放到外壳上，压紧。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 4, "start": 52.0, "end": 55.5, "en": "Take a screw from the screw cup.", "check": "Worker holds one screw at the screw hole of the body.", "check_th": "ถือสกรูหนึ่งตัวไว้ที่รูสกรูของตัวเรือน", "th": "หยิบสกรูหนึ่งตัวจากถ้วยสกรู", "my": "ဝက်အူခွက်ထဲမှ ဝက်အူတစ်ချောင်း ယူပါ", "km": "យកខ្ចៅមួយពីចានខ្ចៅ", "lo": "ຢິບສະກູໜຶ່ງໂຕຈາກຖ້ວຍສະກູ", "vi": "Lấy một con vít từ cốc đựng vít.", "zh": "从螺丝杯里拿一颗螺丝。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 5, "start": 55.5, "end": 60.0, "en": "Tighten the screw with the yellow screwdriver.", "check": "Screw sits flush and the cover plate does not move when pushed.", "check_th": "สกรูจมเรียบ กดแผ่นปิดแล้วไม่ขยับ", "th": "ขันสกรูให้แน่นด้วยไขควงด้ามเหลือง", "my": "အဝါရောင်ဝက်အူလှည့်ဖြင့် ဝက်အူကို တင်းအောင်လှည့်ပါ", "km": "មួលខ្ចៅឱ្យតឹង ដោយទួណឺវីសដៃលឿង", "lo": "ຂັນສະກູໃຫ້ແໜ້ນ ດ້ວຍໄຂຄວງດ້າມເຫຼືອງ", "vi": "Vặn chặt vít bằng tua vít cán vàng.", "zh": "用黄柄螺丝刀拧紧螺丝。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}]}, "rec": {"active": "original", "recordings": [{"id": "original", "is_original": true, "active": true, "created": "2026-12-16T20:26:57+05:30", "title": "Switch housing assembly", "upload": null, "source_url": null, "trim": null, "clip_url": "/media/clip.mp4?v=1a27eb9822c2a5b9eb", "poster_url": "/media/poster.jpg?v=1a27eb982b820797", "clip_duration_s": 60.0, "worker": {"display": "hands_only", "name": "", "collected_by": "", "collected_on": "", "signed": false}, "consent": {"people": "unasked", "ai": "yes", "robots": "unasked", "face": "unasked", "share_pct": null}, "checks": {"owned": true, "no_private": false}, "consent_confirmed": false, "consent_missing": ["Teach people not asked", "Robot labs not asked", "Name and face not asked", "Who asked him", "Signed in his own language"], "consent_log": [{"at": "2026-12-16T21:42:52+05:30", "change": "AI drafting changed from not asked to yes"}, {"at": "2026-12-16T21:42:52+05:30", "change": "We own this recording changed to yes"}], "steps": [{"id": 1, "start": 0.0, "end": 22.0, "en": "Use tweezers to set brass contacts into the black body.", "check": "Each slot has a brass contact sitting straight, not loose.", "check_th": "ทุกช่องมีหน้าสัมผัสทองเหลืองวางตรง ไม่หลวม", "th": "ใช้แหนบใส่หน้าสัมผัสทองเหลืองเข้าในตัวเรือนสีดำ", "my": "ညှပ်ဖြင့် ကြေးဝါအဆက်များကို အနက်ရောင်ကိုယ်ထည်ထဲ ထည့်ပါ", "km": "ប្រើដង្កៀប ដាក់បន្ទះលង្ហិនចូលក្នុងតួខ្មៅ", "lo": "ໃຊ້ແໜບ ໃສ່ໜ້າສຳຜັດທອງເຫຼືອງເຂົ້າໃນຕົວເຄື່ອງສີດຳ", "vi": "Dùng nhíp gắn tiếp điểm đồng thau vào thân màu đen.", "zh": "用镊子把黄铜触片装进黑色外壳。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 2, "start": 22.0, "end": 45.0, "en": "Turn the body, fix bent contacts with tweezers and green pliers.", "check": "All contacts and pins are straight and seated on every side.", "check_th": "หน้าสัมผัสและขาทุกอันตรง เข้าที่ครบทุกด้าน", "th": "หมุนตัวเรือน จัดหน้าสัมผัสที่งอด้วยแหนบและคีมด้ามเขียว", "my": "ကိုယ်ထည်ကိုလှည့်ပြီး ကွေးနေသောအဆက်များကို ညှပ်နှင့် အစိမ်းရောင်ပလာယာဖြင့် ပြင်ပါ", "km": "បង្វិលតួ កែបន្ទះលង្ហិនដែលកោង ដោយដង្កៀប និងដង្កាប់ដៃបៃតង", "lo": "ໝຸນຕົວເຄື່ອງ ແກ້ໜ້າສຳຜັດທີ່ງໍ ດ້ວຍແໜບ ແລະ ຄີມດ້າມຂຽວ", "vi": "Xoay thân, chỉnh tiếp điểm cong bằng nhíp và kìm cán xanh.", "zh": "转动外壳，用镊子和绿柄钳子把弯的触片弄正。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 3, "start": 45.0, "end": 52.0, "en": "Place a black cover plate on the body and press it down.", "check": "Cover plate lies flat and the pins stick out through its holes.", "check_th": "แผ่นปิดวางเรียบ ขาโผล่ออกตามรู", "th": "วางแผ่นปิดสีดำบนตัวเรือน แล้วกดให้แน่น", "my": "အနက်ရောင်အဖုံးပြားကို ကိုယ်ထည်ပေါ်တင်ပြီး ဖိချပါ", "km": "ដាក់បន្ទះគម្របខ្មៅលើតួ ហើយសង្កត់ចុះ", "lo": "ວາງແຜ່ນປິດສີດຳໃສ່ຕົວເຄື່ອງ ແລ້ວກົດລົງ", "vi": "Đặt tấm nắp đen lên thân rồi ấn xuống.", "zh": "把黑色盖板放到外壳上，压紧。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 4, "start": 52.0, "end": 55.5, "en": "Take a screw from the screw cup.", "check": "Worker holds one screw at the screw hole of the body.", "check_th": "ถือสกรูหนึ่งตัวไว้ที่รูสกรูของตัวเรือน", "th": "หยิบสกรูหนึ่งตัวจากถ้วยสกรู", "my": "ဝက်အူခွက်ထဲမှ ဝက်အူတစ်ချောင်း ယူပါ", "km": "យកខ្ចៅមួយពីចានខ្ចៅ", "lo": "ຢິບສະກູໜຶ່ງໂຕຈາກຖ້ວຍສະກູ", "vi": "Lấy một con vít từ cốc đựng vít.", "zh": "从螺丝杯里拿一颗螺丝。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 5, "start": 55.5, "end": 60.0, "en": "Tighten the screw with the yellow screwdriver.", "check": "Screw sits flush and the cover plate does not move when pushed.", "check_th": "สกรูจมเรียบ กดแผ่นปิดแล้วไม่ขยับ", "th": "ขันสกรูให้แน่นด้วยไขควงด้ามเหลือง", "my": "အဝါရောင်ဝက်အူလှည့်ဖြင့် ဝက်အူကို တင်းအောင်လှည့်ပါ", "km": "មួលខ្ចៅឱ្យតឹង ដោយទួណឺវីសដៃលឿង", "lo": "ຂັນສະກູໃຫ້ແໜ້ນ ດ້ວຍໄຂຄວງດ້າມເຫຼືອງ", "vi": "Vặn chặt vít bằng tua vít cán vàng.", "zh": "用黄柄螺丝刀拧紧螺丝。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}], "draft_source": "ai", "hands": {"frames_total": 1800, "frames_with_hands": 1786, "both": 1659}, "has_3d": true, "job": null, "ready": {"clip": true, "steps": true, "approved": 0, "steps_total": 5, "hands": true, "consent": false, "owned": true, "no_private": false, "can_activate": false, "why_not": ["It is in the demo now"]}, "draft": {"allowed": true, "why_not": "", "frames": 121, "cost_usd": 0.73}, "reaction": null, "thanks": []}], "limits": {"max_upload_bytes": 4294967296, "clip_min_s": 5.0, "clip_max_s": 120.0}}, "rec_original": {"id": "original", "is_original": true, "active": true, "created": "2026-12-16T20:26:57+05:30", "title": "Switch housing assembly", "upload": null, "source_url": null, "trim": null, "clip_url": "/media/clip.mp4?v=1a27eb9822c2a5b9eb", "poster_url": "/media/poster.jpg?v=1a27eb982b820797", "clip_duration_s": 60.0, "worker": {"display": "hands_only", "name": "", "collected_by": "", "collected_on": "", "signed": false}, "consent": {"people": "unasked", "ai": "yes", "robots": "unasked", "face": "unasked", "share_pct": null}, "checks": {"owned": true, "no_private": false}, "consent_confirmed": false, "consent_missing": ["Teach people not asked", "Robot labs not asked", "Name and face not asked", "Who asked him", "Signed in his own language"], "consent_log": [{"at": "2026-12-16T21:42:52+05:30", "change": "AI drafting changed from not asked to yes"}, {"at": "2026-12-16T21:42:52+05:30", "change": "We own this recording changed to yes"}], "steps": [{"id": 1, "start": 0.0, "end": 22.0, "en": "Use tweezers to set brass contacts into the black body.", "check": "Each slot has a brass contact sitting straight, not loose.", "check_th": "ทุกช่องมีหน้าสัมผัสทองเหลืองวางตรง ไม่หลวม", "th": "ใช้แหนบใส่หน้าสัมผัสทองเหลืองเข้าในตัวเรือนสีดำ", "my": "ညှပ်ဖြင့် ကြေးဝါအဆက်များကို အနက်ရောင်ကိုယ်ထည်ထဲ ထည့်ပါ", "km": "ប្រើដង្កៀប ដាក់បន្ទះលង្ហិនចូលក្នុងតួខ្មៅ", "lo": "ໃຊ້ແໜບ ໃສ່ໜ້າສຳຜັດທອງເຫຼືອງເຂົ້າໃນຕົວເຄື່ອງສີດຳ", "vi": "Dùng nhíp gắn tiếp điểm đồng thau vào thân màu đen.", "zh": "用镊子把黄铜触片装进黑色外壳。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 2, "start": 22.0, "end": 45.0, "en": "Turn the body, fix bent contacts with tweezers and green pliers.", "check": "All contacts and pins are straight and seated on every side.", "check_th": "หน้าสัมผัสและขาทุกอันตรง เข้าที่ครบทุกด้าน", "th": "หมุนตัวเรือน จัดหน้าสัมผัสที่งอด้วยแหนบและคีมด้ามเขียว", "my": "ကိုယ်ထည်ကိုလှည့်ပြီး ကွေးနေသောအဆက်များကို ညှပ်နှင့် အစိမ်းရောင်ပလာယာဖြင့် ပြင်ပါ", "km": "បង្វិលតួ កែបន្ទះលង្ហិនដែលកោង ដោយដង្កៀប និងដង្កាប់ដៃបៃតង", "lo": "ໝຸນຕົວເຄື່ອງ ແກ້ໜ້າສຳຜັດທີ່ງໍ ດ້ວຍແໜບ ແລະ ຄີມດ້າມຂຽວ", "vi": "Xoay thân, chỉnh tiếp điểm cong bằng nhíp và kìm cán xanh.", "zh": "转动外壳，用镊子和绿柄钳子把弯的触片弄正。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 3, "start": 45.0, "end": 52.0, "en": "Place a black cover plate on the body and press it down.", "check": "Cover plate lies flat and the pins stick out through its holes.", "check_th": "แผ่นปิดวางเรียบ ขาโผล่ออกตามรู", "th": "วางแผ่นปิดสีดำบนตัวเรือน แล้วกดให้แน่น", "my": "အနက်ရောင်အဖုံးပြားကို ကိုယ်ထည်ပေါ်တင်ပြီး ဖိချပါ", "km": "ដាក់បន្ទះគម្របខ្មៅលើតួ ហើយសង្កត់ចុះ", "lo": "ວາງແຜ່ນປິດສີດຳໃສ່ຕົວເຄື່ອງ ແລ້ວກົດລົງ", "vi": "Đặt tấm nắp đen lên thân rồi ấn xuống.", "zh": "把黑色盖板放到外壳上，压紧。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 4, "start": 52.0, "end": 55.5, "en": "Take a screw from the screw cup.", "check": "Worker holds one screw at the screw hole of the body.", "check_th": "ถือสกรูหนึ่งตัวไว้ที่รูสกรูของตัวเรือน", "th": "หยิบสกรูหนึ่งตัวจากถ้วยสกรู", "my": "ဝက်အူခွက်ထဲမှ ဝက်အူတစ်ချောင်း ယူပါ", "km": "យកខ្ចៅមួយពីចានខ្ចៅ", "lo": "ຢິບສະກູໜຶ່ງໂຕຈາກຖ້ວຍສະກູ", "vi": "Lấy một con vít từ cốc đựng vít.", "zh": "从螺丝杯里拿一颗螺丝。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}, {"id": 5, "start": 55.5, "end": 60.0, "en": "Tighten the screw with the yellow screwdriver.", "check": "Screw sits flush and the cover plate does not move when pushed.", "check_th": "สกรูจมเรียบ กดแผ่นปิดแล้วไม่ขยับ", "th": "ขันสกรูให้แน่นด้วยไขควงด้ามเหลือง", "my": "အဝါရောင်ဝက်အူလှည့်ဖြင့် ဝက်အူကို တင်းအောင်လှည့်ပါ", "km": "មួលខ្ចៅឱ្យតឹង ដោយទួណឺវីសដៃលឿង", "lo": "ຂັນສະກູໃຫ້ແໜ້ນ ດ້ວຍໄຂຄວງດ້າມເຫຼືອງ", "vi": "Vặn chặt vít bằng tua vít cán vàng.", "zh": "用黄柄螺丝刀拧紧螺丝。", "th_status": "draft", "my_status": "draft", "km_status": "draft", "lo_status": "draft", "vi_status": "draft", "zh_status": "draft", "reviewed": false}], "draft_source": "ai", "hands": {"frames_total": 1800, "frames_with_hands": 1786, "both": 1659}, "has_3d": true, "job": null, "ready": {"clip": true, "steps": true, "approved": 0, "steps_total": 5, "hands": true, "consent": false, "owned": true, "no_private": false, "can_activate": false, "why_not": ["It is in the demo now"]}, "draft": {"allowed": true, "why_not": "", "frames": 121, "cost_usd": 0.73}, "reaction": null, "thanks": []}, "accounts": {"accounts": [], "sessions": [], "lessons": [{"id": "original", "title": "Switch housing assembly", "active": true}]}, "tests": {"tests": [], "steps_total": 5}, "reason": "Public demo: his hand data is not included here."};
  const KEY = "muekru.demo.state.v1";
  const READ_ONLY = "This is a public demo. Nothing is saved.";
  const ids = (SNAP.labels.steps || []).map((s) => s.id);
  const clone = (o) => JSON.parse(JSON.stringify(o));

  function load() {
    try { const s = JSON.parse(localStorage.getItem(KEY) || "null"); if (s && s.run_id) return s; } catch (_) {}
    return fresh();
  }
  function fresh() {
    const s = clone(SNAP.state.state);
    s.run_id = "demo-" + Date.now().toString(36);
    s.screen = 1; s.step = ids[0]; s.ticks = []; s.language = s.language || "th";
    s.consent_live = { lesson: true, robot: false };
    s.version = 1;
    return s;
  }
  function save(s) { s.version = (s.version || 0) + 1; try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (_) {} return s; }

  function snapshot() {
    const st = load();
    const out = clone(SNAP.state);
    out.state = st;
    const lesson = st.consent_live && st.consent_live.lesson === true;
    out.lesson_open = lesson;
    out.lesson_reason = lesson ? "Open for teaching people." : "The worker said no.";
    out.content_open = lesson;
    out.content_reason = lesson ? "Open for teaching people." : "He said no. His video and his steps are not shown.";
    out.robot_open = false;
    out.reason = SNAP.reason;
    out.run_pass = null; out.pass_used = null;
    out.robot_no_simulated = false;
    return out;
  }

  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
  const nope = (msg = READ_ONLY, status = 403) => json({ error: msg }, status);

  function bodyOf(init) {
    try { return init && typeof init.body === "string" ? JSON.parse(init.body) : {}; } catch (_) { return {}; }
  }

  function post(path, b) {
    const s = load();
    switch (path) {
      case "/api/screen":
        if (![1, 2, 3, 4, 5].includes(b.screen)) return nope("screen must be 1 to 5", 400);
        s.screen = b.screen; save(s); return json({ ok: true });
      case "/api/step": {
        if ("step" in b) { if (!ids.includes(b.step)) return nope("Unknown step", 400); s.step = b.step; }
        else { const i = Math.max(0, ids.indexOf(s.step)); s.step = ids[Math.max(0, Math.min(ids.length - 1, i + (b.delta || 0)))]; }
        save(s); return json({ ok: true });
      }
      case "/api/language": {
        const langs = (SNAP.state.languages || []).map((l) => l.code);
        if (b.cycle) { const i = langs.indexOf(s.language); s.language = langs[(i + 1) % langs.length]; }
        else if (langs.includes(b.language)) s.language = b.language;
        else return nope("Pick a language from the list", 400);
        save(s); return json({ ok: true });
      }
      case "/api/tick": {
        const t = new Set(s.ticks || []);
        if (b.action === "next") { const n = ids.find((i) => !t.has(i)); if (n !== undefined) s.ticks = [...(s.ticks || []), n]; }
        else if (b.action === "undo") s.ticks = (s.ticks || []).slice(0, -1);
        else if (ids.includes(b.id)) s.ticks = b.ticked ? [...new Set([...(s.ticks || []), b.id])] : (s.ticks || []).filter((x) => x !== b.id);
        save(s); return json({ ok: true });
      }
      case "/api/reset": save(Object.assign(fresh(), { screen: s.screen })); return json({ ok: true });
      case "/api/consent": {
        if (!["lesson", "robot"].includes(b.kind)) return nope("kind must be lesson or robot", 400);
        const v = b.toggle ? !s.consent_live[b.kind] : !!b.value;
        if (b.kind === "robot" && v) return nope(SNAP.reason);
        s.consent_live[b.kind] = v; save(s); return json({ ok: true });
      }
      default: return nope();
    }
  }

  function get(path) {
    switch (path) {
      case "/api/health": return json({ ok: true, mode: SNAP.state.mode });
      case "/api/state": return json(snapshot());
      case "/api/labels": return json(SNAP.labels);
      case "/api/rec": return json(SNAP.rec);
      case "/api/rec/original": return json(SNAP.rec_original);
      case "/api/accounts": return json(SNAP.accounts);
      case "/api/tests": return json(SNAP.tests);
      case "/api/tap/status": return json({ enabled: false });
      case "/api/coach/step": return json({ error: "Not in the public demo." }, 404);
      case "/api/hands": case "/api/hands3d": case "/api/robot": case "/api/table/video":
      case "/api/table/hands3d": case "/api/export": return nope(SNAP.reason);
      default: return json({ error: "Not in the public demo." }, 404);
    }
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return realFetch(input, init);
    const method = (init.method || (typeof input !== "string" && input.method) || "GET").toUpperCase();
    return method === "GET" || method === "HEAD" ? get(url.pathname) : post(url.pathname, bodyOf(init));
  };

  // Media the app asks for by address: the public placeholders.
  // (/media/clip.mp4 and /media/poster.jpg are static files in this site.)

  // A small, fixed note so nobody mistakes this for the real app.
  function badge() {
    if (document.getElementById("demo-badge")) return;
    const b = document.createElement("div");
    b.id = "demo-badge";
    b.textContent = "Public demo · no footage · nothing is saved";
    b.style.cssText = "position:fixed;left:14px;bottom:14px;z-index:2147483000;padding:6px 12px;border-radius:8px;" +
      "background:#fdf1d6;color:#8a5a00;font:600 13px/1.3 'Bai Jamjuree',system-ui,sans-serif;" +
      "box-shadow:0 1px 0 rgba(21,33,29,.12);pointer-events:none";
    document.body.appendChild(b);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", badge); else badge();
})();
