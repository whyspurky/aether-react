import type { AppearanceSection } from './SettingsSidebar';
import { SectionBackground } from './appearance/SectionBackground';
import { SectionLayout } from './appearance/SectionLayout';
import { SectionMini } from './appearance/SectionMini';
import { SectionMotionWindow } from './appearance/SectionMotionWindow';
import { SectionPlayer } from './appearance/SectionPlayer';
import { SectionPresets } from './appearance/SectionPresets';
import { SectionShape } from './appearance/SectionShape';
import { SectionTheme } from './appearance/SectionTheme';
import { SectionType } from './appearance/SectionType';

// разделы внешнего вида: пункты и порядок повторяют md/APPEARANCE.md
export function SettingsTabAppearance({ section }: { section: AppearanceSection }) {
  return (
    <>
      {section === 'theme' && <SectionTheme />}
      {section === 'background' && <SectionBackground />}
      {section === 'type' && <SectionType />}
      {section === 'shape' && <SectionShape />}
      {section === 'layout' && <SectionLayout />}
      {section === 'player' && <SectionPlayer />}
      {section === 'mini' && <SectionMini />}
      {section === 'motion' && <SectionMotionWindow />}
      {section === 'presets' && <SectionPresets />}
    </>
  );
}
