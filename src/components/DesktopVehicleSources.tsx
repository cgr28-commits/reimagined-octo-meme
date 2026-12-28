import { desktopVehicleSources, type VehicleArtId } from '@/lib/vehicle-art-sources';

/** Picture sources apply at desktop widths only; existing mobile fallbacks stay untouched. */
export default function DesktopVehicleSources({ vehicle, sizes = '100vw' }: {
  vehicle: VehicleArtId;
  sizes?: string;
}) {
  // Keys stay "avif" and "webp", as before, so the pages built ahead of time come out byte for byte the same.
  return <>{desktopVehicleSources(vehicle, sizes).map(source => (
    <source key={source.type.replace('image/', '')} media={source.media} type={source.type} sizes={source.sizes}
      srcSet={source.srcSet} />
  ))}</>;
}
