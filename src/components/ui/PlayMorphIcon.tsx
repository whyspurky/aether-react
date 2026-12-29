import { useStore } from '@store/store';
import { MorphPlayIcon } from './MorphPlayIcon';

// обертка для главного окна: берет настройку движения из стора и передает чистому морфу
export function PlayMorphIcon({ playing, size = 18 }: { playing: boolean; size?: number }) {
  const motion = useStore((s) => s.perf.motionTransitions && s.appearance.motion.speed > 0);
  return <MorphPlayIcon playing={playing} size={size} motion={motion} />;
}
