import React, { createContext, useContext, useState, useMemo, useCallback } from 'react';
import { ThreeDTour, Room } from '../../types';
import { Vec3, calculateDistanceMeters } from '../../lib/3d/coordinates';
import { isExternalTourUrl, isGaussianSplatUrl, isMeshAssetUrl } from '../../lib/3d/spz-parser';
import type { TourRenderMode } from './TourControls';

export type TourMode = 'gaussian' | 'mesh' | 'panorama' | 'external' | 'depth';

export type BaseTourCapabilityMode = 'gaussian' | 'mesh' | 'panorama' | 'external';

export interface TourCapabilities {
  isExternal: boolean;
  hasGaussian: boolean;
  hasMesh: boolean;
  hasPanorama: boolean;
  availableModes: BaseTourCapabilityMode[];
}

/**
 * Pure capability resolver shared by TourEngine and TourViewer without forcing a
 * synthetic 'depth' fallback mode (TourViewer checks availability explicitly).
 */
export function deriveTourCapabilities(
  tour?: ThreeDTour,
  options: { requireExternalUrl?: boolean } = {}
): TourCapabilities {
  const rawExternal = Boolean(
    tour?.source === 'matterport' ||
      tour?.source === 'polycam' ||
      tour?.source === 'kuula' ||
      tour?.provider === 'matterport' ||
      tour?.provider === 'polycam' ||
      tour?.provider === 'kuula' ||
      isExternalTourUrl(tour?.assetUrl, tour?.source)
  );
  const isExternal = options.requireExternalUrl ? rawExternal && Boolean(tour?.assetUrl) : rawExternal;
  const hasGaussian = Boolean(
    tour?.representation?.gaussianSplat?.url ||
      (!isExternal && isGaussianSplatUrl(tour?.assetUrl))
  );
  const hasMesh = Boolean(
    tour?.representation?.mesh?.url ||
      (!isExternal && isMeshAssetUrl(tour?.assetUrl))
  );
  const hasPanorama = Boolean(
    tour?.representation?.panorama?.url ||
      (tour?.representation?.panorama?.urls && tour.representation.panorama.urls.length > 0)
  );

  const availableModes: BaseTourCapabilityMode[] = [];
  if (hasGaussian) availableModes.push('gaussian');
  if (hasMesh) availableModes.push('mesh');
  if (hasPanorama) availableModes.push('panorama');
  if (isExternal) availableModes.push('external');

  return { isExternal, hasGaussian, hasMesh, hasPanorama, availableModes };
}

export function resolveTourMetricCalibration(
  tour?: ThreeDTour,
  currentMode: TourMode | TourRenderMode = 'gaussian'
): boolean {
  return Boolean(
    tour?.qualityReport?.certification
      ? tour.qualityReport.certification.metricCertified
      : ((currentMode === 'gaussian'
          ? tour?.representation?.gaussianSplat?.isCalibratedMetric
          : tour?.representation?.mesh?.isCalibratedMetric) ??
        tour?.isCalibratedMetric ??
        tour?.representation?.mesh?.isCalibratedMetric ??
        tour?.representation?.gaussianSplat?.isCalibratedMetric)
  );
}

export interface TourEngineState {
  currentMode: TourMode;
  availableModes: TourMode[];
  activeRoomId: string | null;
  activeRoom: Room | null;
  showFloorPlan: boolean;
  showMeasure: boolean;
  isFullscreen: boolean;
  isCalibrated: boolean;
  scaleFactor: number;
}

export interface TourEngineActions {
  setMode: (mode: TourMode) => void;
  selectRoom: (roomId: string) => void;
  toggleFloorPlan: () => void;
  toggleMeasure: () => void;
  toggleFullscreen: () => void;
  calculateSpatialDistance: (a: Vec3, b: Vec3) => number;
  toMeters: (units: number) => number;
}

export interface TourEngineHookReturn extends TourEngineState, TourEngineActions {}

/**
 * useTourEngine: The central state machine and coordinator for 3D walkthroughs.
 * Controls representations (3DGS, Mesh, Panorama, External, Photo Relief),
 * manages smooth room transitions, and coordinates physical metric units.
 */
export function useTourEngine(tour?: ThreeDTour, fallbackImagesCount = 0): TourEngineHookReturn {
  const rooms = useMemo(() => tour?.rooms || [], [tour]);

  // Determine available representations without conflating External URLs with Gaussian Splats
  const capabilities = useMemo(() => deriveTourCapabilities(tour), [tour]);
  const hasPhotos = fallbackImagesCount > 0;

  const availableModes = useMemo(() => {
    const modes: TourMode[] = [...capabilities.availableModes];
    if (hasPhotos || modes.length === 0) modes.push('depth');
    return modes;
  }, [capabilities, hasPhotos]);

  const [currentMode, setCurrentMode] = useState<TourMode>(availableModes[0] || 'gaussian');
  const [activeRoomId, setActiveRoomId] = useState<string | null>(rooms[0]?.id || null);
  const [showFloorPlan, setShowFloorPlan] = useState(false);
  const [showMeasure, setShowMeasure] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const activeRoom = useMemo(
    () => rooms.find((r) => r.id === activeRoomId) || rooms[0] || null,
    [rooms, activeRoomId]
  );

  const isCalibrated = resolveTourMetricCalibration(tour, currentMode);
  const scaleFactor = 1.0; // 1:1 metric scale when calibrated

  const setMode = useCallback(
    (mode: TourMode) => {
      if (availableModes.includes(mode)) {
        setCurrentMode(mode);
      } else {
        // Fallback cascade: gaussian -> mesh -> panorama -> depth
        const fallback =
          availableModes.find((m) => m === 'gaussian') ||
          availableModes.find((m) => m === 'mesh') ||
          availableModes.find((m) => m === 'panorama') ||
          'depth';
        setCurrentMode(fallback);
      }
    },
    [availableModes]
  );

  const selectRoom = useCallback((roomId: string) => {
    setActiveRoomId(roomId);
  }, []);

  const toggleFloorPlan = useCallback(() => {
    setShowFloorPlan((prev) => !prev);
  }, []);

  const toggleMeasure = useCallback(() => {
    setShowMeasure((prev) => !prev);
  }, []);

  const toggleFullscreen = useCallback(() => {
    setIsFullscreen((prev) => !prev);
  }, []);

  const calculateSpatialDistance = useCallback(
    (a: Vec3, b: Vec3) => {
      const rawDistance = calculateDistanceMeters(a, b);
      return isCalibrated ? rawDistance * scaleFactor : rawDistance;
    },
    [isCalibrated, scaleFactor]
  );

  const toMeters = useCallback(
    (units: number) => {
      return isCalibrated ? units * scaleFactor : units;
    },
    [isCalibrated, scaleFactor]
  );

  return {
    currentMode,
    availableModes,
    activeRoomId,
    activeRoom,
    showFloorPlan,
    showMeasure,
    isFullscreen,
    isCalibrated,
    scaleFactor,
    setMode,
    selectRoom,
    toggleFloorPlan,
    toggleMeasure,
    toggleFullscreen,
    calculateSpatialDistance,
    toMeters,
  };
}

const TourEngineContext = createContext<TourEngineHookReturn | null>(null);

export const TourEngineProvider: React.FC<{
  tour?: ThreeDTour;
  fallbackImagesCount?: number;
  children: React.ReactNode;
}> = ({ tour, fallbackImagesCount, children }) => {
  const engine = useTourEngine(tour, fallbackImagesCount);
  return <TourEngineContext.Provider value={engine}>{children}</TourEngineContext.Provider>;
};

export function useTourContext(): TourEngineHookReturn {
  const ctx = useContext(TourEngineContext);
  if (!ctx) {
    throw new Error('useTourContext must be used within a TourEngineProvider');
  }
  return ctx;
}
