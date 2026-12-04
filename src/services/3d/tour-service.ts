/**
 * HETTETY 3D - Tour Service
 * Handles assembling, updating, and formatting multi-representation ThreeDTour models.
 */

import { ThreeDTour, Room, Waypoint, ThreeDTourQualityReport } from '../../types';

export interface BuildThreeDTourOptions {
  meshUrl?: string;
  splatSizeBytes?: number;
  splatCount?: number;
  meshSizeBytes?: number;
  source?: ThreeDTour['source'];
  pipelineVersion?: string;
  processingJobId?: string;
  preflightCaptureValidation?: ThreeDTour['preflightCaptureValidation'];
  omitDefaultLods?: boolean;
}

export const buildDefaultThreeDTour = (
  assetUrl: string,
  format: 'spz' | 'ply' | 'glb' = 'spz',
  rooms: Room[] = [],
  qualityReport?: ThreeDTourQualityReport,
  isCalibratedMetric: boolean = false,
  lodUrls?: { high?: string; medium?: string; low?: string },
  options: BuildThreeDTourOptions = {}
): ThreeDTour => {
  const isSplat = format === 'spz' || format === 'ply';
  const now = new Date().toISOString();
  const resolvedLodUrls =
    lodUrls ||
    (options.omitDefaultLods
      ? undefined
      : {
          high: assetUrl,
          medium: assetUrl.replace(/\.spz$/, '_med.spz'),
          low: assetUrl.replace(/\.spz$/, '_low.spz'),
        });

  const gaussianSplat = isSplat && assetUrl
    ? {
        format,
        url: assetUrl,
        ...(resolvedLodUrls ? { lodUrls: resolvedLodUrls } : {}),
        ...(typeof options.splatSizeBytes === 'number' ? { sizeBytes: options.splatSizeBytes } : {}),
        ...(typeof options.splatCount === 'number' ? { splatCount: options.splatCount } : {}),
        isCalibratedMetric,
      }
    : undefined;

  const resolvedMeshUrl = !isSplat ? assetUrl : options.meshUrl;
  const mesh = resolvedMeshUrl
    ? {
        format: 'glb' as const,
        url: resolvedMeshUrl,
        ...(typeof options.meshSizeBytes === 'number' ? { sizeBytes: options.meshSizeBytes } : {}),
        isCalibratedMetric,
      }
    : undefined;

  return {
    status: 'ready',
    source: options.source || 'hettety_capture',
    provider: 'hettety',
    representation: {
      gaussianSplat,
      mesh,
    },
    assetUrl: assetUrl || resolvedMeshUrl || '',
    format,
    isCalibratedMetric,
    rooms,
    qualityReport: qualityReport || undefined,
    ...(options.preflightCaptureValidation ? { preflightCaptureValidation: options.preflightCaptureValidation } : {}),
    pipelineVersion: options.pipelineVersion || '1.0.0',
    createdAt: now,
    updatedAt: now,
    ...(options.processingJobId ? { processingJobId: options.processingJobId } : {}),
  };
};

export const hasValidTourRepresentation = (tour: ThreeDTour | undefined): boolean => {
  if (!tour) return false;
  return Boolean(
    tour.representation?.gaussianSplat?.url ||
    tour.representation?.mesh?.url ||
    tour.representation?.panorama?.url ||
    tour.assetUrl
  );
};
