const PORTRAIT = /(?:portrait|close view|close-up|chân dung|giới thiệu|commander|king|general|vua|tướng)/iu;
const BATTLE = /(?:battle|combat|charge|attack|cannon|explod|giao chiến|xung phong|khai hỏa|pháo|tấn công)/iu;
const ARMY = /(?:army|troops|soldiers|formation|quân đội|binh lính|đội hình)/iu;
const SHIP = /(?:ship|boat|fleet|vessel|thuyền|tàu|hạm đội)/iu;
const ARCHITECTURE = /(?:fort|palace|temple|gate|building|citadel|thành|cung điện|đền|kiến trúc)/iu;
const OBJECT = /(?:document|letter|seal|weapon|artifact|thư|chiếu|ấn|vũ khí|hiện vật)/iu;
const CROWD = /(?:crowd|villagers|people gather|đám đông|dân chúng)/iu;

export function classifyVisual(scene) {
  const text = [scene.narration, scene.visual_subject, scene.primarySubject, scene.primaryAction, scene.setting].join(' ');
  if (scene.media_type === 'MAP') return 'MAP';
  if (scene.media_type === 'GRAPHIC') return 'GRAPHIC';
  if (BATTLE.test(text)) return scene.motion_score >= 70 ? 'ACTION' : 'BATTLE';
  if (SHIP.test(text)) return 'SHIP';
  if (ARMY.test(text)) return 'ARMY_FORMATION';
  if (CROWD.test(text)) return 'CROWD';
  if (ARCHITECTURE.test(text)) return 'ARCHITECTURE';
  if (OBJECT.test(text)) return 'OBJECT_DETAIL';
  if (PORTRAIT.test(text)) return 'PORTRAIT';
  if (/(?:forest|river|mountain|landscape|village|field|sông|núi|rừng|làng|cánh đồng)/iu.test(text)) return 'ENVIRONMENT';
  return scene.shot?.framing?.includes('wide') ? 'CHARACTER_WIDE' : 'CHARACTER_MEDIUM';
}

function shotClass(scene) {
  const text = `${scene.shot_type || ''} ${scene.shot?.framing || ''}`;
  if (/aerial|high-angle/i.test(text)) return 'AERIAL';
  if (scene.media_type === 'MAP') return 'MAP_VIEW';
  if (/detail/i.test(text)) return 'DETAIL';
  if (/close/i.test(text)) return 'CLOSE_UP';
  if (/wide/i.test(text)) return 'WIDE';
  return 'MEDIUM';
}

const ALTERNATIVE_SHOTS = ['MEDIUM', 'WIDE', 'DETAIL', 'AERIAL'];
const SHOT_TEXT = { MEDIUM: 'medium documentary shot', WIDE: 'wide establishing shot', DETAIL: 'detail-rich close view', AERIAL: 'high-angle contextual view' };
const CAMERA = ['slow leftward composition', 'slow rightward composition', 'centered restrained composition'];

export function applyVisualVariety(scenes) {
  let continuity = { time_of_day: 'daylight unless narration specifies otherwise', weather: 'stable clear weather unless narration specifies otherwise', location: '' };
  for (let index = 0; index < scenes.length; index += 1) {
    const scene = scenes[index];
    if (!scene.locked && !scene.manual_override) scene.visual_category = classifyVisual(scene);
    else scene.visual_category ||= classifyVisual(scene);
    scene.shot_type = scene.shot_type || scene.shot?.framing || 'MEDIUM';
    scene.camera_direction = scene.camera_direction || scene.shot?.movement || 'centered restrained composition';
    const text = `${scene.narration} ${scene.setting || ''} ${scene.location || ''}`;
    const time = /(?:night|ban đêm|đêm tối)/iu.test(text) ? 'night' : /(?:dawn|sunrise|bình minh|rạng sáng)/iu.test(text) ? 'dawn' : /(?:sunset|dusk|hoàng hôn)/iu.test(text) ? 'dusk' : null;
    const weather = /(?:rain|storm|mưa|bão)/iu.test(text) ? 'rain or storm' : /(?:fog|mist|sương)/iu.test(text) ? 'mist or fog' : null;
    continuity = { time_of_day: time || continuity.time_of_day, weather: weather || continuity.weather, location: scene.location || scene.setting || continuity.location };
    if (!scene.locked) {
      scene.time_of_day = continuity.time_of_day;
      scene.weather = continuity.weather;
      scene.continuity_context = { ...continuity, recurring_subject: scene.visual_subject || scene.primarySubject || '', major_visual_state: scene.primaryAction || scene.visualIntent || '' };
    }
    if (scene.locked || scene.manual_override) continue;
    const recent = scenes.slice(Math.max(0, index - 3), index);
    const sameCategory = recent.filter(item => item.visual_category === scene.visual_category).length;
    const currentShot = shotClass(scene);
    const sameShot = recent.slice(-2).filter(item => shotClass(item) === currentShot).length;
    const sameCamera = recent.slice(-2).filter(item => item.camera_direction === scene.camera_direction).length;
    const sameSubject = recent.slice(-2).filter(item => String(item.visual_subject).toLowerCase() === String(scene.visual_subject).toLowerCase()).length;
    scene.repetition_score = Math.min(100, sameCategory * 24 + sameShot * 18 + sameCamera * 12 + sameSubject * 10);
    const portraitRun = recent.length >= 2 && ['PORTRAIT', 'CHARACTER_MEDIUM'].includes(scene.visual_category) && recent.slice(-2).every(item => ['PORTRAIT', 'CHARACTER_MEDIUM'].includes(item.visual_category));
    if (sameShot >= 2 || portraitRun || sameCategory >= 3) {
      const alternative = ALTERNATIVE_SHOTS[(index + 1) % ALTERNATIVE_SHOTS.length];
      scene.shot_type = SHOT_TEXT[alternative];
      scene.camera_direction = CAMERA[index % CAMERA.length];
      scene.focus_target = portraitRun ? `${scene.visual_subject} within the historically relevant environment` : scene.focus_target;
      if (portraitRun && scene.visual_category === 'PORTRAIT') scene.visual_category = 'CHARACTER_WIDE';
    } else if (sameCamera >= 2) scene.camera_direction = CAMERA[index % CAMERA.length];
  }
  return scenes;
}
