import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Compass,
  Users,
  LogOut,
  Navigation,
  X,
  CheckCircle2,
  Clock,
  Smartphone,
  Search,
  MapPin,
  Plus,
  Minus,
  LocateFixed,
  Maximize2,
  ChevronUp,
  Play,
  Square,
  Activity,
  Bluetooth,
  Radio,
  Laptop,
  ChevronDown,
  Edit3,
  RefreshCw,
  Layers,
  Tag,
} from 'lucide-react';
import {
  BuildingPeer,
  LivePresenceUser,
  SimulatorBeacon,
  SimulatorNode,
  SimulatorEdge,
  UserPose,
} from '../types/simulator';
import {
  computeDistanceFieldFromOrigin,
  findWallFreePath,
  lookupWalkableDistance,
  rssiToDistance,
  runAStarBetweenCoordinates,
  simulateRawRssi,
  solveTrilateration,
  updateKalman1D,
} from '../utils/simulatorEngine';
import {
  AntiShakeStepDetector,
  FLOOR_ROOMS,
  FLOOR_WALL_SEGMENTS,
  resolveWallCollision,
  smoothHeadingDegrees,
} from '../utils/floorPhysics';
import {
  detectDeviceType,
  getOrCreateTabSessionId,
  getSavedPresenceProfile,
  LiveFloorPresenceClient,
  pickAvatarColor,
  PresenceConnectionStatus,
  savePresenceProfile,
  SavedPresenceProfile,
} from '../services/presenceService';
import {
  clusterCrowdedMarkers,
  getAdaptivePinScale,
  getPersonInitials,
  getShortPersonLabel,
  LabelRect,
  LabelVisibilityMode,
  MarkerCluster,
  placeCollisionAwareLabel,
  PlacedLabelResult,
  SpatialMarkerItem,
} from '../utils/mapLabelEngine';
import hassaanAvatarUrl from '../assets/images/avatar_hassaan_tariq_1795517014448.jpg';
import sarahAvatarUrl from '../assets/images/avatar_sarah_jenkins_1795517014872.jpg';
import marcusAvatarUrl from '../assets/images/avatar_marcus_vance_1795517013866.jpg';
import elenaAvatarUrl from '../assets/images/avatar_elena_rostova_1795517014872.jpg';

interface CleanNavigationDashboardProps {
  currentUser: { name: string; role: string; email: string; avatarUrl?: string };
  onSignOut: () => void;
}

type DirectoryTab = 'people' | 'rooms';
type BleSupportState = 'checking' | 'available' | 'connected' | 'unsupported' | 'denied';

interface TelemetryBeaconSnapshot extends SimulatorBeacon {
  rawDistance: number;
}

interface MapCamera {
  scale: number; // pixels per meter
  panX: number;  // screen px offset of world origin (0,0)
  panY: number;
}

const WORLD_BOUNDS = {
  minX: 1.0,
  maxX: 31.0,
  minY: 1.0,
  maxY: 24.0,
  width: 30.0,
  height: 23.0,
  centerX: 16.0,
  centerY: 12.5,
};

const ROOM_CODES: Record<string, string> = {
  room_101: '101',
  room_102: '102',
  room_103: '103',
  room_104: '104',
  room_105: '105',
  corr_center: 'ATRIUM',
};

const BEACON_ANCHORS: Array<{ id: string; name: string; x: number; y: number }> = [
  { id: 'B1', name: 'NW Concourse', x: 11.2, y: 7.0 },
  { id: 'B2', name: 'NE Concourse', x: 20.8, y: 7.0 },
  { id: 'B3', name: 'SW Concourse', x: 11.2, y: 17.0 },
  { id: 'B4', name: 'SE Concourse', x: 20.8, y: 17.0 },
];

const SIMULATION_TARGETS: Array<{ kind: 'peer' | 'room'; id: string }> = [
  { kind: 'peer', id: 'peer_hassaan' },
  { kind: 'room', id: 'room_101' },
  { kind: 'peer', id: 'peer_marcus' },
  { kind: 'room', id: 'room_103' },
  { kind: 'room', id: 'room_105' },
];

const BLE_OPTIONAL_SERVICES = [
  'generic_access',
  'device_information',
  'battery_service',
  'heart_rate',
  '0000feaa-0000-1000-8000-00805f9b34fb',
  '0000fe9a-0000-1000-8000-00805f9b34fb',
];

type BleScanMode = 'beacons' | 'prefix' | 'all';

interface WebBluetoothGattCharacteristic {
  readValue: () => Promise<DataView>;
}

interface WebBluetoothGattService {
  getCharacteristic: (uuid: string | number) => Promise<WebBluetoothGattCharacteristic>;
}

interface WebBluetoothGattServer {
  connected: boolean;
  connect: () => Promise<WebBluetoothGattServer>;
  disconnect: () => void;
  getPrimaryService: (uuid: string | number) => Promise<WebBluetoothGattService>;
}

interface WebBluetoothDeviceLike {
  id: string;
  name?: string;
  gatt?: WebBluetoothGattServer;
  watchAdvertisements?: () => Promise<void>;
  addEventListener?: (type: string, listener: (ev: Event) => void) => void;
  removeEventListener?: (type: string, listener: (ev: Event) => void) => void;
}

interface WebBluetoothNavigatorLike {
  requestDevice: (opts: {
    acceptAllDevices?: boolean;
    filters?: Array<{ namePrefix?: string; services?: Array<string | number> }>;
    optionalServices?: Array<string | number>;
  }) => Promise<WebBluetoothDeviceLike>;
  getDevices?: () => Promise<WebBluetoothDeviceLike[]>;
}

interface PairedBleInfo {
  id: string;
  displayName: string;
  rawName: string;
  manufacturer: string | null;
  model: string | null;
  batteryPct: number | null;
  rssi: number | null;
  connected: boolean;
  lastUpdated: string;
}

function isCrypticBleName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (/^unknown(\s+or\s+unsupported)?\s+device/i.test(trimmed)) return true;
  if (/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(trimmed)) return true;
  if (/^[0-9a-f]{8,}$/i.test(trimmed)) return true;
  return false;
}

function formatCleanBleName(
  rawName?: string | null,
  meta?: { gapName?: string | null; manufacturer?: string | null; model?: string | null; id?: string }
): string {
  const cleanStr = (val?: string | null) =>
    (val ?? '')
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/^LE[_-\s]+/i, '')
      .replace(/\s+/g, ' ')
      .trim();

  const gap = cleanStr(meta?.gapName);
  if (gap && !isCrypticBleName(gap)) return gap;

  const raw = cleanStr(rawName);
  if (raw && !isCrypticBleName(raw)) return raw;

  const mfg = cleanStr(meta?.manufacturer);
  const mdl = cleanStr(meta?.model);
  if (mfg && mdl) return `${mfg} ${mdl}`;
  if (mfg) return `${mfg} Beacon`;
  if (mdl) return mdl;

  const suffix = (meta?.id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(-4).toUpperCase();
  return suffix ? `BLE Beacon #${suffix}` : 'BLE Beacon';
}

function computeRemainingDistanceAlongPolyline(
  pose: { x: number; y: number },
  coords: Array<{ x: number; y: number }>
): number {
  if (coords.length < 2) return 0;

  let bestSegIdx = 0;
  let bestProjDistSq = Infinity;
  let bestT = 0;

  for (let i = 0; i < coords.length - 1; i++) {
    const ax = coords[i].x;
    const ay = coords[i].y;
    const bx = coords[i + 1].x;
    const by = coords[i + 1].y;
    const vx = bx - ax;
    const vy = by - ay;
    const lenSq = vx * vx + vy * vy;
    const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, ((pose.x - ax) * vx + (pose.y - ay) * vy) / lenSq)) : 0;
    const px = ax + t * vx;
    const py = ay + t * vy;
    const dSq = (pose.x - px) * (pose.x - px) + (pose.y - py) * (pose.y - py);
    if (dSq < bestProjDistSq) {
      bestProjDistSq = dSq;
      bestSegIdx = i;
      bestT = t;
    }
  }

  const segStart = coords[bestSegIdx];
  const segEnd = coords[bestSegIdx + 1];
  const projX = segStart.x + bestT * (segEnd.x - segStart.x);
  const projY = segStart.y + bestT * (segEnd.y - segStart.y);

  let remaining = Math.hypot(segEnd.x - projX, segEnd.y - projY);
  for (let i = bestSegIdx + 1; i < coords.length - 1; i++) {
    remaining += Math.hypot(coords[i + 1].x - coords[i].x, coords[i + 1].y - coords[i].y);
  }
  return remaining;
}

function createInitialBeacons(poseX: number, poseY: number): TelemetryBeaconSnapshot[] {
  return BEACON_ANCHORS.map((anchor) => {
    const dist = Math.max(0.5, Math.hypot(anchor.x - poseX, anchor.y - poseY));
    const txPower = -59;
    const pathLossN = 2.2;
    const expectedRssi = Number((txPower - 10 * pathLossN * Math.log10(dist)).toFixed(1));
    return {
      id: anchor.id,
      name: anchor.name,
      x: anchor.x,
      y: anchor.y,
      floor: 1,
      txPower,
      pathLossN,
      currentRawRssi: expectedRssi,
      filteredRssi: expectedRssi,
      estimatedDistance: Number(dist.toFixed(2)),
      rawDistance: Number(dist.toFixed(2)),
      kalmanState: {
        q: 0.08,
        r: 2.4,
        p: 1.0,
        x: expectedRssi,
      },
    };
  }  );
}

interface UserAvatarProps {
  src?: string;
  name: string;
  className?: string;
  style?: React.CSSProperties;
}

const UserAvatar: React.FC<UserAvatarProps> = ({ src, name, className = '', style }) => {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const validSrc = src && failedSrc !== src ? src : undefined;
  const initial = (name.trim()[0] || 'U').toUpperCase();

  if (validSrc) {
    return (
      <img
        src={validSrc}
        alt={name}
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(validSrc)}
        className={`${className} object-cover`}
        style={style}
      />
    );
  }

  return (
    <div className={`${className} flex items-center justify-center font-bold`} style={style}>
      {initial}
    </div>
  );
};

export const CleanNavigationDashboard: React.FC<CleanNavigationDashboardProps> = ({
  currentUser,
  onSignOut,
}) => {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const stepDetectorRef = useRef<AntiShakeStepDetector>(new AntiShakeStepDetector());
  const headingRef = useRef<number>(90);
  const rawHeadingRef = useRef<number | null>(null);
  const headingOffsetRef = useRef<number>(0);
  const lastHeadingSyncRef = useRef<number>(0);
  const wallHitUntilRef = useRef<number>(0);
  const sensorCleanupRef = useRef<(() => void) | null>(null);
  const shakeHintTimerRef = useRef<number | null>(null);

  // Viewport size, 2D/2.5D architectural tilt & ref-driven 60fps camera (zero React re-renders during pan/zoom/anim)
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 960,
    height: 700,
  });
  const viewportSizeRef = useRef<{ width: number; height: number }>({
    width: 960,
    height: 700,
  });
  const [is25DMode, setIs25DMode] = useState(false);
  const [labelMode, setLabelMode] = useState<LabelVisibilityMode>('auto');
  const hoveredMarkerIdRef = useRef<string | null>(null);
  const [selectedInspectId, setSelectedInspectId] = useState<string | null>(null);
  const [isCanvasHoverInteractive, setIsCanvasHoverInteractive] = useState(false);
  const [activeClusterPopover, setActiveClusterPopover] = useState<MarkerCluster | null>(null);
  const renderedClustersRef = useRef<MarkerCluster[]>([]);
  const cameraRef = useRef<MapCamera>({
    scale: 26,
    panX: 80,
    panY: 40,
  });
  const cameraAnimRef = useRef<number | null>(null);
  const pulseAnimRef = useRef<number>(0);
  const needsCanvasPaintRef = useRef<boolean>(true);
  const staticLayerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticOccupiedLabelsRef = useRef<LabelRect[]>([]);
  const staticCacheKeyRef = useRef<string>('');
  const visualUserPoseRef = useRef<{ x: number; y: number }>({ x: 16.0, y: 12.5 });
  const visualPeerCoordsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const focusHighlightRef = useRef<{
    x: number;
    y: number;
    color: string;
    until: number;
  } | null>(null);
  const isManualCameraRef = useRef(false);

  const cycleLabelMode = useCallback(() => {
    setLabelMode((prev) => (prev === 'auto' ? 'all' : prev === 'all' ? 'minimal' : 'auto'));
  }, []);

  useEffect(() => {
    viewportSizeRef.current = viewportSize;
    needsCanvasPaintRef.current = true;
  }, [viewportSize]);

  useEffect(() => {
    if (!activeClusterPopover) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActiveClusterPopover(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeClusterPopover]);

  // Pointer & Touch gesture tracking for smooth pan/pinch-zoom without breaking tap selection
  const pointerStateRef = useRef<{
    isDragging: boolean;
    movedPx: number;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
    pinchDist: number | null;
    pinchMidX: number;
    pinchMidY: number;
    origScale: number;
  }>({
    isDragging: false,
    movedPx: 0,
    startX: 0,
    startY: 0,
    origPanX: 0,
    origPanY: 0,
    pinchDist: null,
    pinchMidX: 0,
    pinchMidY: 0,
    origScale: 26,
  });

  // Active Building Peers (Multi-User Network)
  const [peers, setPeers] = useState<BuildingPeer[]>([
    {
      id: 'peer_hassaan',
      fullName: 'Hassaan Tariq',
      email: 'hassaan@enterprise.io',
      role: 'Lead Architect',
      department: 'Executive Suite',
      x: 26.0,
      y: 20.0,
      floor: 1,
      isOnline: true,
      avatarColor: '#F59E0B',
      avatarUrl: hassaanAvatarUrl,
      lastUpdated: 'Live',
    },
    {
      id: 'peer_sarah',
      fullName: 'Dr. Sarah Jenkins',
      email: 'sarah.j@enterprise.io',
      role: 'RF Engineer',
      department: 'Lab 101',
      x: 6.0,
      y: 5.0,
      floor: 1,
      isOnline: true,
      avatarColor: '#EC4899',
      avatarUrl: sarahAvatarUrl,
      lastUpdated: 'Live',
    },
    {
      id: 'peer_marcus',
      fullName: 'Marcus Vance',
      email: 'm.vance@enterprise.io',
      role: 'Director of Product',
      department: 'Conference Room A',
      x: 26.0,
      y: 5.0,
      floor: 1,
      isOnline: true,
      avatarColor: '#38BDF8',
      avatarUrl: marcusAvatarUrl,
      lastUpdated: 'Live',
    },
    {
      id: 'peer_elena',
      fullName: 'Elena Rostova',
      email: 'elena@enterprise.io',
      role: 'Operations Lead',
      department: 'Cafeteria',
      x: 6.0,
      y: 20.0,
      floor: 1,
      isOnline: true,
      avatarColor: '#10B981',
      avatarUrl: elenaAvatarUrl,
      lastUpdated: 'Live',
    },
  ]);

  const nodes: SimulatorNode[] = useMemo(
    () => [
      { id: 'room_101', label: 'Lab 101', x: 6.0, y: 5.0, floor: 1, type: 'room' },
      { id: 'room_102', label: 'Conference Room A', x: 26.0, y: 5.0, floor: 1, type: 'room' },
      { id: 'room_103', label: 'Cafeteria', x: 6.0, y: 20.0, floor: 1, type: 'room' },
      { id: 'room_104', label: 'Executive Suite', x: 26.0, y: 20.0, floor: 1, type: 'room' },
      { id: 'room_105', label: 'Server Hub', x: 16.0, y: 2.8, floor: 1, type: 'room' },
      { id: 'corr_center', label: 'Central Atrium', x: 16.0, y: 12.5, floor: 1, type: 'corridor' },
      { id: 'corr_north', label: 'North Corridor', x: 16.0, y: 7.2, floor: 1, type: 'corridor' },
      { id: 'corr_south', label: 'South Lobby', x: 16.0, y: 19.5, floor: 1, type: 'corridor' },
      { id: 'corr_west', label: 'West Concourse', x: 7.0, y: 12.5, floor: 1, type: 'corridor' },
      { id: 'corr_east', label: 'East Concourse', x: 25.0, y: 12.5, floor: 1, type: 'corridor' },
    ],
    []
  );

  const edges: SimulatorEdge[] = useMemo(
    () => [
      { fromId: 'corr_center', toId: 'corr_north', weight: 5.3 },
      { fromId: 'corr_center', toId: 'corr_south', weight: 7.0 },
      { fromId: 'corr_center', toId: 'corr_west', weight: 9.0 },
      { fromId: 'corr_center', toId: 'corr_east', weight: 9.0 },
      { fromId: 'corr_north', toId: 'room_101', weight: 10.2 },
      { fromId: 'corr_north', toId: 'room_102', weight: 10.2 },
      { fromId: 'corr_north', toId: 'room_105', weight: 4.4 },
      { fromId: 'corr_south', toId: 'room_103', weight: 10.0 },
      { fromId: 'corr_south', toId: 'room_104', weight: 10.0 },
      { fromId: 'corr_west', toId: 'room_101', weight: 7.5 },
      { fromId: 'corr_west', toId: 'room_103', weight: 7.5 },
      { fromId: 'corr_east', toId: 'room_102', weight: 7.5 },
      { fromId: 'corr_east', toId: 'room_104', weight: 7.5 },
    ],
    []
  );

  const roomDestinations = useMemo(
    () => nodes.filter((n) => n.type === 'room'),
    [nodes]
  );

  const [userPose, setUserPose] = useState<UserPose>({
    x: 16.0,
    y: 12.5,
    floor: 1,
    heading: 90,
    stepCount: 0,
    totalDistanceMeters: 0,
    accuracy: 1.0,
  });

  const [targetPeerId, setTargetPeerId] = useState<string | null>('peer_hassaan');
  const [targetRoomId, setTargetRoomId] = useState<string | null>(null);
  const [targetLiveUserId, setTargetLiveUserId] = useState<string | null>(null);

  // Live Multi-User Presence & Demo Bots Toggle state
  const deviceType = useMemo(() => detectDeviceType(), []);
  const localPresenceTabId = useMemo(() => getOrCreateTabSessionId(), []);
  const [presenceProfile, setPresenceProfile] = useState<SavedPresenceProfile | null>(() =>
    getSavedPresenceProfile()
  );
  const [joinNameInput, setJoinNameInput] = useState<string>(() => {
    const saved = getSavedPresenceProfile();
    if (saved?.name) return saved.name;
    const raw = currentUser.name.trim();
    return raw && raw.toLowerCase() !== 'navigator' ? raw : '';
  });
  const [isJoinPromptOpen, setIsJoinPromptOpen] = useState<boolean>(() => !getSavedPresenceProfile());
  const [liveUsers, setLiveUsers] = useState<LivePresenceUser[]>([]);
  const [presenceStatus, setPresenceStatus] = useState<PresenceConnectionStatus>('disconnected');
  const [isOnlineDropdownOpen, setIsOnlineDropdownOpen] = useState(false);
  const [showDemoBots, setShowDemoBots] = useState(true);
  const [isSpotPickerActive, setIsSpotPickerActive] = useState(false);
  const presenceClientRef = useRef<LiveFloorPresenceClient | null>(null);

  // Mobile Bottom Sheet Directory State (desktop uses always-visible left sidebar)
  const [isMobileSheetOpen, setIsMobileSheetOpen] = useState(false);
  const [directoryTab, setDirectoryTab] = useState<DirectoryTab>('people');
  const [directorySearch, setDirectorySearch] = useState('');

  // Motion sensors, Live Simulation & Telemetry HUD state
  const [motionSensorsActive, setMotionSensorsActive] = useState(false);
  const [sensorStatusMessage, setSensorStatusMessage] = useState<string>('Enable Motion');

  const [isSimulating, setIsSimulating] = useState(false);
  const [isTelemetryOpen, setIsTelemetryOpen] = useState(false);
  const [bleState, setBleState] = useState<BleSupportState>('checking');
  const [bleDeviceName, setBleDeviceName] = useState<string | null>(null);
  const [bleSuggestionDismissed, setBleSuggestionDismissed] = useState(false);
  const [isBleModalOpen, setIsBleModalOpen] = useState(false);
  const [bleScanMode, setBleScanMode] = useState<BleScanMode>('beacons');
  const [bleNamePrefix, setBleNamePrefix] = useState('');
  const [bleBusy, setBleBusy] = useState(false);
  const [bleStatusNote, setBleStatusNote] = useState<string | null>(null);
  const [blePairedDevice, setBlePairedDevice] = useState<PairedBleInfo | null>(null);
  const [bleKnownDevices, setBleKnownDevices] = useState<PairedBleInfo[]>([]);
  const [bleCustomAlias, setBleCustomAlias] = useState('');
  const bleDeviceRef = useRef<WebBluetoothDeviceLike | null>(null);
  const bleAdvCleanupRef = useRef<(() => void) | null>(null);
  const motionSensorsActiveRef = useRef<boolean>(false);
  const [lockedRoute, setLockedRoute] = useState<{
    targetId: string;
    pathCoordinates: { x: number; y: number }[];
    totalDistance: number;
    pathNodeIds: string[];
  } | null>(null);

  const [beacons, setBeacons] = useState<TelemetryBeaconSnapshot[]>(() =>
    createInitialBeacons(16.0, 12.5)
  );
  const [rawTrilatPose, setRawTrilatPose] = useState<{ x: number; y: number } | null>(null);
  const [kalmanTrilatPose, setKalmanTrilatPose] = useState<{ x: number; y: number } | null>(null);
  const [rawJitterError, setRawJitterError] = useState<number>(0);
  const [kalmanError, setKalmanError] = useState<number>(0);

  const userPoseRef = useRef<UserPose>(userPose);
  const beaconsRef = useRef<TelemetryBeaconSnapshot[]>(beacons);
  const activeRouteRef = useRef<ReturnType<typeof runAStarBetweenCoordinates>>(null);
  const activeTargetRef = useRef<{
    id: string;
    name: string;
    subtext: string;
    coords: { x: number; y: number };
    isPeer: boolean;
  } | null>(null);
  const showDemoBotsRef = useRef<boolean>(showDemoBots);
  const simRuntimeRef = useRef<{
    strideAccumMeters: number;
    dwellTicks: number;
    routeCycleIndex: number;
    routeTargetId: string | null;
    routeGoalX: number;
    routeGoalY: number;
    routeCoords: Array<{ x: number; y: number }>;
    segIndex: number;
  }>({
    strideAccumMeters: 0,
    dwellTicks: 0,
    routeCycleIndex: 0,
    routeTargetId: null,
    routeGoalX: 0,
    routeGoalY: 0,
    routeCoords: [],
    segIndex: 0,
  });

  useEffect(() => {
    showDemoBotsRef.current = showDemoBots;
  }, [showDemoBots]);

  useEffect(() => {
    userPoseRef.current = userPose;
    if (presenceClientRef.current) {
      presenceClientRef.current.updateLocalState({
        x: userPose.x,
        y: userPose.y,
      });
    }
  }, [userPose]);

  useEffect(() => {
    beaconsRef.current = beacons;
  }, [beacons]);

  const avatarImagesRef = useRef<Map<string, HTMLImageElement | 'loading' | 'error'>>(new Map());
  const [avatarLoadTick, setAvatarLoadTick] = useState(0);

  // Preload OAuth & Demo Bot profile avatars with no-referrer for crisp canvas rendering
  useEffect(() => {
    const urls: string[] = [];
    if (currentUser.avatarUrl) urls.push(currentUser.avatarUrl);
    liveUsers.forEach((lu) => {
      if (lu.avatarUrl) urls.push(lu.avatarUrl);
    });
    peers.forEach((p) => {
      if (p.avatarUrl) urls.push(p.avatarUrl);
    });

    urls.forEach((url) => {
      if (avatarImagesRef.current.has(url)) return;
      avatarImagesRef.current.set(url, 'loading');
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.onload = () => {
        avatarImagesRef.current.set(url, img);
        setAvatarLoadTick((tick) => tick + 1);
      };
      img.onerror = () => {
        avatarImagesRef.current.set(url, 'error');
      };
      img.src = url;
    });
  }, [currentUser.avatarUrl, liveUsers, peers]);

  // Connect & sync Live Multi-User Presence over Supabase Realtime channel 'live-indoor-users'
  useEffect(() => {
    if (!presenceProfile) return;

    const client = new LiveFloorPresenceClient({
      localUser: {
        id: localPresenceTabId,
        name: presenceProfile.name,
        color: presenceProfile.color,
        avatarUrl: currentUser.avatarUrl,
        x: userPoseRef.current.x,
        y: userPoseRef.current.y,
        device: deviceType,
        lastSeen: Date.now(),
      },
      onUsersChange: (users) => {
        setLiveUsers(users);
      },
      onStatusChange: (status) => {
        setPresenceStatus(status);
      },
    });

    presenceClientRef.current = client;
    void client.start();

    return () => {
      if (presenceClientRef.current === client) {
        presenceClientRef.current = null;
      }
      void client.stop();
    };
  }, [presenceProfile, localPresenceTabId, deviceType, currentUser.avatarUrl]);

  // Compute camera that fits the entire Floor 1 dead-center inside any viewport with full-bleed presence
  const computeFitCamera = useCallback((w: number, h: number): MapCamera => {
    const isCompact = w < 640;
    const isTablet = w >= 640 && w < 1024;
    const padX = isCompact ? 12 : isTablet ? 24 : 40;
    const padTop = isCompact ? 62 : 70;
    const padBottom = isCompact ? 16 : 36;
    const availW = Math.max(160, w - padX * 2);
    const availH = Math.max(160, h - padTop - padBottom);
    const scale = Math.max(
      10,
      Math.min(46, Math.min(availW / WORLD_BOUNDS.width, availH / WORLD_BOUNDS.height))
    );
    const panX = w / 2 - WORLD_BOUNDS.centerX * scale;
    const panY = padTop + availH / 2 - WORLD_BOUNDS.centerY * scale;
    return { scale, panX, panY };
  }, []);

  const clampCameraPan = useCallback(
    (cam: MapCamera, w: number, h: number): MapCamera => {
      const fit = computeFitCamera(w, h);
      if (cam.scale <= fit.scale * 1.03) {
        return fit;
      }
      const marginX = w * 0.35;
      const marginY = h * 0.35;
      const minPanX = marginX - WORLD_BOUNDS.maxX * cam.scale;
      const maxPanX = w - marginX - WORLD_BOUNDS.minX * cam.scale;
      const minPanY = marginY - WORLD_BOUNDS.maxY * cam.scale;
      const maxPanY = h - marginY - WORLD_BOUNDS.minY * cam.scale;
      return {
        scale: cam.scale,
        panX: Math.max(minPanX, Math.min(maxPanX, cam.panX)),
        panY: Math.max(minPanY, Math.min(maxPanY, cam.panY)),
      };
    },
    [computeFitCamera]
  );

  const cancelCameraAnimation = useCallback(() => {
    if (cameraAnimRef.current !== null) {
      cancelAnimationFrame(cameraAnimRef.current);
      cameraAnimRef.current = null;
    }
  }, []);

  const applyCamera = useCallback((nextCam: MapCamera) => {
    cameraRef.current = nextCam;
    needsCanvasPaintRef.current = true;
  }, []);

  const animateCameraTo = useCallback(
    (targetCam: MapCamera) => {
      cancelCameraAnimation();
      const { width: vw, height: vh } = viewportSizeRef.current;
      const clampedTarget = clampCameraPan(targetCam, vw, vh);
      const prefersReduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (prefersReduced) {
        applyCamera(clampedTarget);
        return;
      }

      const startCam = { ...cameraRef.current };
      const startTime = performance.now();
      const durationMs = 320;

      const step = (now: number) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        applyCamera({
          scale: startCam.scale + (clampedTarget.scale - startCam.scale) * eased,
          panX: startCam.panX + (clampedTarget.panX - startCam.panX) * eased,
          panY: startCam.panY + (clampedTarget.panY - startCam.panY) * eased,
        });
        if (t < 1) {
          cameraAnimRef.current = requestAnimationFrame(step);
        } else {
          cameraAnimRef.current = null;
        }
      };

      cameraAnimRef.current = requestAnimationFrame(step);
    },
    [cancelCameraAnimation, clampCameraPan, applyCamera]
  );

  useEffect(() => {
    return () => cancelCameraAnimation();
  }, [cancelCameraAnimation]);

  const focusMapOnPoint = useCallback(
    (worldX: number, worldY: number, highlightColor = '#38BDF8', minScale?: number) => {
      isManualCameraRef.current = true;
      const { width: vw, height: vh } = viewportSizeRef.current;
      const targetScale = Math.max(
        cameraRef.current.scale,
        minScale ?? (vw < 640 ? 24 : 30)
      );
      focusHighlightRef.current = {
        x: worldX,
        y: worldY,
        color: highlightColor,
        until: Date.now() + 1600,
      };
      needsCanvasPaintRef.current = true;
      animateCameraTo({
        scale: targetScale,
        panX: vw / 2 - worldX * targetScale,
        panY: vh / 2 - worldY * targetScale,
      });
    },
    [animateCameraTo]
  );

  const fitFloorPlan = useCallback(() => {
    isManualCameraRef.current = false;
    const { width: vw, height: vh } = viewportSizeRef.current;
    animateCameraTo(computeFitCamera(vw, vh));
  }, [animateCameraTo, computeFitCamera]);

  const centerOnUser = useCallback(() => {
    focusMapOnPoint(userPoseRef.current.x, userPoseRef.current.y, '#3B82F6');
  }, [focusMapOnPoint]);

  const zoomBy = useCallback(
    (factor: number, focusX?: number, focusY?: number) => {
      cancelCameraAnimation();
      const { width: vw, height: vh } = viewportSizeRef.current;
      const fit = computeFitCamera(vw, vh);
      const prev = cameraRef.current;
      const nextScale = Math.max(fit.scale, Math.min(72, prev.scale * factor));
      if (nextScale <= fit.scale * 1.03) {
        isManualCameraRef.current = false;
        applyCamera(fit);
        return;
      }
      isManualCameraRef.current = true;
      const fx = focusX ?? vw / 2;
      const fy = focusY ?? vh / 2;
      const worldX = (fx - prev.panX) / prev.scale;
      const worldY = (fy - prev.panY) / prev.scale;
      applyCamera(
        clampCameraPan(
          {
            scale: nextScale,
            panX: fx - worldX * nextScale,
            panY: fy - worldY * nextScale,
          },
          vw,
          vh
        )
      );
    },
    [cancelCameraAnimation, computeFitCamera, clampCameraPan, applyCamera]
  );

  // Keep map locked dead-center across viewport resizes unless user intentionally zoomed in
  useEffect(() => {
    const el = mapContainerRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        viewportSizeRef.current = { width: w, height: h };
        setViewportSize({ width: w, height: h });
        if (!isManualCameraRef.current) {
          applyCamera(computeFitCamera(w, h));
        } else {
          applyCamera(clampCameraPan(cameraRef.current, w, h));
        }
      }
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [computeFitCamera, clampCameraPan, applyCamera]);

  // Detect Web Bluetooth availability & previously paired devices
  useEffect(() => {
    const nav =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { bluetooth?: WebBluetoothNavigatorLike })
        : null;
    if (nav && 'bluetooth' in nav && nav.bluetooth) {
      setBleState('available');
      if (typeof nav.bluetooth.getDevices === 'function') {
        void nav.bluetooth
          .getDevices()
          .then((devices) => {
            setBleKnownDevices(
              devices.map((d) => ({
                id: d.id,
                displayName: formatCleanBleName(d.name, { id: d.id }),
                rawName: d.name || '',
                manufacturer: null,
                model: null,
                batteryPct: null,
                rssi: null,
                connected: Boolean(d.gatt?.connected),
                lastUpdated: 'Saved',
              }))
            );
          })
          .catch(() => {});
      }
    } else {
      setBleState('unsupported');
    }
  }, []);

  // Close mobile sheet, telemetry drawer, online dropdown, or BLE modal on Escape
  useEffect(() => {
    if (!isMobileSheetOpen && !isTelemetryOpen && !isOnlineDropdownOpen && !isBleModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMobileSheetOpen(false);
        setIsTelemetryOpen(false);
        setIsOnlineDropdownOpen(false);
        setIsBleModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobileSheetOpen, isTelemetryOpen, isOnlineDropdownOpen, isBleModalOpen]);

  // Step Forward immediately along live headingRef direction (sync ref + throttled React commit)
  const stepForward = useCallback((stepLength = 0.7) => {
    const cur = userPoseRef.current;
    const liveHeading = headingRef.current;
    const roundedHeading = Math.round(liveHeading);
    const headingRad = ((liveHeading - 90) * Math.PI) / 180;
    const dx = Math.cos(headingRad) * stepLength;
    const dy = Math.sin(headingRad) * stepLength;

    const resolved = resolveWallCollision(cur.x, cur.y, dx, dy);
    const actualMoved = Math.hypot(resolved.x - cur.x, resolved.y - cur.y);

    if (resolved.hitWall) {
      wallHitUntilRef.current = Date.now() + 450;
    }

    if (actualMoved < 0.03) {
      userPoseRef.current = { ...cur, heading: roundedHeading };
      needsCanvasPaintRef.current = true;
      setUserPose((prev) => (prev.heading === roundedHeading ? prev : { ...prev, heading: roundedHeading }));
      return;
    }

    const nextPose: UserPose = {
      ...cur,
      x: resolved.x,
      y: resolved.y,
      heading: roundedHeading,
      stepCount: cur.stepCount + 1,
      totalDistanceMeters: Number((cur.totalDistanceMeters + actualMoved).toFixed(1)),
    };
    userPoseRef.current = nextPose;
    needsCanvasPaintRef.current = true;
    presenceClientRef.current?.updateLocalState({ x: nextPose.x, y: nextPose.y });
    setUserPose(nextPose);
  }, []);

  const displayedDemoBots = useMemo(
    () => (showDemoBots ? peers : []),
    [showDemoBots, peers]
  );

  const activeTarget = useMemo(() => {
    if (targetLiveUserId) {
      const liveUser = liveUsers.find((u) => u.id === targetLiveUserId);
      if (liveUser) {
        return {
          id: liveUser.id,
          name: liveUser.name,
          subtext: `Live User · ${liveUser.device === 'mobile' ? 'Mobile' : 'Laptop'}`,
          coords: { x: liveUser.x, y: liveUser.y },
          isPeer: true,
        };
      }
    }
    if (targetPeerId && showDemoBots) {
      const peer = peers.find((p) => p.id === targetPeerId);
      if (peer) {
        return {
          id: peer.id,
          name: peer.fullName,
          subtext: `${peer.department} · ${peer.role}`,
          coords: { x: peer.x, y: peer.y },
          isPeer: true,
        };
      }
    }
    if (targetRoomId) {
      const room = nodes.find((n) => n.id === targetRoomId);
      if (room) {
        return {
          id: room.id,
          name: room.label,
          subtext: `Room ${ROOM_CODES[room.id] || ''} · Floor 1`,
          coords: { x: room.x, y: room.y },
          isPeer: false,
        };
      }
    }
    return null;
  }, [targetLiveUserId, liveUsers, targetPeerId, showDemoBots, targetRoomId, peers, nodes]);

  // Lock the active A* path when Motion Sensors are enabled so navigation stays on one fixed route
  useEffect(() => {
    motionSensorsActiveRef.current = motionSensorsActive;
    if (!motionSensorsActive || !activeTarget) {
      setLockedRoute((prev) => (prev ? null : prev));
      return;
    }

    setLockedRoute((prev) => {
      if (prev && prev.targetId === activeTarget.id) {
        return prev;
      }
      const computed = runAStarBetweenCoordinates(
        nodes,
        edges,
        { x: userPoseRef.current.x, y: userPoseRef.current.y },
        activeTarget.coords
      );
      if (!computed) return null;
      return {
        targetId: activeTarget.id,
        pathCoordinates: computed.pathCoordinates,
        totalDistance: computed.totalDistance,
        pathNodeIds: computed.pathNodeIds,
      };
    });
  }, [motionSensorsActive, activeTarget, nodes, edges]);

  const activeRoute = useMemo(() => {
    if (!activeTarget) return null;
    if (
      !isSimulating &&
      motionSensorsActive &&
      lockedRoute &&
      lockedRoute.targetId === activeTarget.id
    ) {
      return {
        pathCoordinates: lockedRoute.pathCoordinates,
        totalDistance: lockedRoute.totalDistance,
        pathNodeIds: lockedRoute.pathNodeIds,
      };
    }
    return runAStarBetweenCoordinates(
      nodes,
      edges,
      { x: userPose.x, y: userPose.y },
      activeTarget.coords
    );
  }, [isSimulating, motionSensorsActive, lockedRoute, userPose.x, userPose.y, activeTarget, nodes, edges]);

  const liveDirectDistance = useMemo(() => {
    if (!activeTarget) return 0;
    return Math.hypot(activeTarget.coords.x - userPose.x, activeTarget.coords.y - userPose.y);
  }, [userPose.x, userPose.y, activeTarget]);

  const remainingDistanceMeters = useMemo(() => {
    if (!activeTarget) return 0;
    if (
      !isSimulating &&
      motionSensorsActive &&
      lockedRoute &&
      lockedRoute.targetId === activeTarget.id &&
      lockedRoute.pathCoordinates.length >= 2
    ) {
      return computeRemainingDistanceAlongPolyline(
        { x: userPose.x, y: userPose.y },
        lockedRoute.pathCoordinates
      );
    }
    if (activeRoute && activeRoute.totalDistance > 0) {
      return activeRoute.totalDistance;
    }
    return liveDirectDistance;
  }, [
    isSimulating,
    activeTarget,
    motionSensorsActive,
    lockedRoute,
    userPose.x,
    userPose.y,
    activeRoute,
    liveDirectDistance,
  ]);

  const hasArrived = Boolean(activeTarget && liveDirectDistance < 1.4);

  // Single-source Dijkstra distance field (~0.3ms total for ALL live users, demo bots & rooms)
  const walkableDistancesById = useMemo(() => {
    const map = new Map<string, number>();
    const origin = { x: userPose.x, y: userPose.y };
    const field = computeDistanceFieldFromOrigin(origin);
    for (let i = 0; i < liveUsers.length; i++) {
      const lu = liveUsers[i];
      map.set(lu.id, lookupWalkableDistance(field, { x: lu.x, y: lu.y }));
    }
    for (let i = 0; i < displayedDemoBots.length; i++) {
      const peer = displayedDemoBots[i];
      map.set(peer.id, lookupWalkableDistance(field, { x: peer.x, y: peer.y }));
    }
    for (let i = 0; i < roomDestinations.length; i++) {
      const room = roomDestinations[i];
      map.set(room.id, lookupWalkableDistance(field, { x: room.x, y: room.y }));
    }
    return map;
  }, [userPose.x, userPose.y, liveUsers, displayedDemoBots, roomDestinations]);

  const filteredLiveUsers = useMemo(() => {
    const q = directorySearch.trim().toLowerCase();
    if (!q) return liveUsers;
    return liveUsers.filter(
      (u) => u.name.toLowerCase().includes(q) || u.device.toLowerCase().includes(q)
    );
  }, [liveUsers, directorySearch]);

  const filteredPeers = useMemo(() => {
    const q = directorySearch.trim().toLowerCase();
    if (!q) return displayedDemoBots;
    return displayedDemoBots.filter(
      (p) =>
        p.fullName.toLowerCase().includes(q) ||
        p.department.toLowerCase().includes(q) ||
        p.role.toLowerCase().includes(q)
    );
  }, [displayedDemoBots, directorySearch]);

  const filteredRooms = useMemo(() => {
    const q = directorySearch.trim().toLowerCase();
    if (!q) return roomDestinations;
    return roomDestinations.filter((r) => r.label.toLowerCase().includes(q));
  }, [roomDestinations, directorySearch]);

  useEffect(() => {
    activeRouteRef.current = activeRoute;
  }, [activeRoute]);

  useEffect(() => {
    activeTargetRef.current = activeTarget;
  }, [activeTarget]);

  const pickNextSimTarget = useCallback((advance = false) => {
    const canUsePeers = showDemoBotsRef.current;
    const len = SIMULATION_TARGETS.length;
    const startOffset = advance ? 1 : 0;
    for (let i = 0; i < len; i++) {
      const idx = (simRuntimeRef.current.routeCycleIndex + startOffset + i) % len;
      const cand = SIMULATION_TARGETS[idx];
      if (cand.kind === 'room' || canUsePeers) {
        simRuntimeRef.current.routeCycleIndex = idx;
        return cand;
      }
    }
    return { kind: 'room' as const, id: 'room_101' };
  }, []);

  const applySimTarget = useCallback((pick: { kind: 'peer' | 'room'; id: string }) => {
    simRuntimeRef.current.routeTargetId = null;
    simRuntimeRef.current.routeCoords = [];
    simRuntimeRef.current.segIndex = 0;
    setTargetLiveUserId(null);
    if (pick.kind === 'peer') {
      setTargetPeerId(pick.id);
      setTargetRoomId(null);
    } else {
      setTargetRoomId(pick.id);
      setTargetPeerId(null);
    }
  }, []);

  const toggleLiveSimulation = useCallback(() => {
    if (!isSimulating) {
      setBleSuggestionDismissed(true);
      simRuntimeRef.current.dwellTicks = 0;
      simRuntimeRef.current.strideAccumMeters = 0;
      simRuntimeRef.current.routeTargetId = null;
      simRuntimeRef.current.routeCoords = [];
      simRuntimeRef.current.segIndex = 0;

      const curTarget = activeTargetRef.current;
      const curPose = userPoseRef.current;
      const isAlreadyAtTarget =
        curTarget &&
        Math.hypot(curTarget.coords.x - curPose.x, curTarget.coords.y - curPose.y) < 1.25;

      if (!curTarget || isAlreadyAtTarget) {
        applySimTarget(pickNextSimTarget(Boolean(isAlreadyAtTarget)));
      }
      setIsSimulating(true);
    } else {
      simRuntimeRef.current.routeTargetId = null;
      simRuntimeRef.current.routeCoords = [];
      simRuntimeRef.current.segIndex = 0;
      setRawTrilatPose(null);
      setKalmanTrilatPose(null);
      setIsSimulating(false);
    }
  }, [isSimulating, applySimTarget, pickNextSimTarget]);

  const hydrateBleDeviceInfo = useCallback(async (device: WebBluetoothDeviceLike) => {
    if (bleAdvCleanupRef.current) {
      bleAdvCleanupRef.current();
      bleAdvCleanupRef.current = null;
    }
    bleDeviceRef.current = device;

    const decoder = new TextDecoder('utf-8');
    let gapName: string | null = null;
    let manufacturer: string | null = null;
    let model: string | null = null;
    let batteryPct: number | null = null;
    let connected = Boolean(device.gatt?.connected);

    if (device.gatt) {
      try {
        const gattServer = await Promise.race([
          device.gatt.connect(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500)),
        ]);
        connected = Boolean(gattServer?.connected);

        const readTextChar = async (serviceUuid: string | number, charUuid: string | number) => {
          try {
            const svc = await gattServer.getPrimaryService(serviceUuid);
            const ch = await svc.getCharacteristic(charUuid);
            const val = await ch.readValue();
            return decoder.decode(val.buffer).replace(/\0/g, '').trim() || null;
          } catch {
            return null;
          }
        };

        gapName = await readTextChar('generic_access', 0x2a00);
        manufacturer = await readTextChar('device_information', 0x2a29);
        model = await readTextChar('device_information', 0x2a24);

        try {
          const batSvc = await gattServer.getPrimaryService('battery_service');
          const batCh = await batSvc.getCharacteristic(0x2a19);
          const batVal = await batCh.readValue();
          if (batVal.byteLength > 0) {
            batteryPct = batVal.getUint8(0);
          }
        } catch {
          // Battery service optional
        }
      } catch {
        // Device may be broadcast-only (iBeacon/Eddystone) without GATT server
      }
    }

    const displayName = formatCleanBleName(device.name, {
      gapName,
      manufacturer,
      model,
      id: device.id,
    });
    const nowLabel = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const info: PairedBleInfo = {
      id: device.id,
      displayName,
      rawName: device.name || '',
      manufacturer,
      model,
      batteryPct,
      rssi: null,
      connected,
      lastUpdated: nowLabel,
    };

    setBleDeviceName(displayName);
    setBleCustomAlias(displayName);
    setBlePairedDevice(info);
    setBleState('connected');
    setIsSimulating(false);
    setBleSuggestionDismissed(true);
    setBleStatusNote(
      connected ? 'GATT connected · Name verified' : 'Paired · Passive BLE beacon mode'
    );

    if (typeof device.watchAdvertisements === 'function' && device.addEventListener) {
      const onAdv = (ev: Event) => {
        const adv = ev as Event & { rssi?: number; name?: string };
        const liveRssi = typeof adv.rssi === 'number' ? adv.rssi : null;
        if (liveRssi !== null) {
          setBlePairedDevice((prev) =>
            prev
              ? {
                  ...prev,
                  rssi: liveRssi,
                  lastUpdated: new Date().toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  }),
                }
              : prev
          );
          setBeacons((prevBeacons) =>
            prevBeacons.map((b, idx) => {
              if (idx !== 0) return b;
              const kalman = updateKalman1D(b.kalmanState, liveRssi);
              return {
                ...b,
                currentRawRssi: liveRssi,
                filteredRssi: Number(kalman.x.toFixed(1)),
                rawDistance: Number(rssiToDistance(liveRssi, b.txPower, b.pathLossN).toFixed(2)),
                estimatedDistance: Number(rssiToDistance(kalman.x, b.txPower, b.pathLossN).toFixed(2)),
                kalmanState: { q: kalman.q, r: kalman.r, p: kalman.p, x: kalman.x },
              };
            })
          );
        }
      };
      device.addEventListener('advertisementreceived', onAdv);
      void device.watchAdvertisements().catch(() => {});
      bleAdvCleanupRef.current = () => {
        device.removeEventListener?.('advertisementreceived', onAdv);
      };
    }

    const nav = navigator as Navigator & { bluetooth?: WebBluetoothNavigatorLike };
    if (nav.bluetooth?.getDevices) {
      void nav.bluetooth
        .getDevices()
        .then((list) => {
          setBleKnownDevices(
            list.map((d) => ({
              id: d.id,
              displayName: d.id === device.id ? displayName : formatCleanBleName(d.name, { id: d.id }),
              rawName: d.name || '',
              manufacturer: d.id === device.id ? manufacturer : null,
              model: d.id === device.id ? model : null,
              batteryPct: d.id === device.id ? batteryPct : null,
              rssi: null,
              connected: d.id === device.id ? connected : Boolean(d.gatt?.connected),
              lastUpdated: d.id === device.id ? nowLabel : 'Saved',
            }))
          );
        })
        .catch(() => {});
    }
  }, []);

  const scanAndPairHardwareBle = useCallback(
    async (modeOverride?: BleScanMode, prefixOverride?: string) => {
      const nav =
        typeof navigator !== 'undefined'
          ? (navigator as Navigator & { bluetooth?: WebBluetoothNavigatorLike })
          : null;
      if (!nav?.bluetooth) {
        setBleState('unsupported');
        setBleSuggestionDismissed(false);
        return;
      }

      const activeMode = modeOverride ?? bleScanMode;
      const prefix = (prefixOverride ?? bleNamePrefix).trim();

      setBleBusy(true);
      setBleStatusNote('Scanning nearby Bluetooth devices...');
      try {
        let requestOpts: {
          acceptAllDevices?: boolean;
          filters?: Array<{ namePrefix?: string; services?: Array<string | number> }>;
          optionalServices?: Array<string | number>;
        };

        if (activeMode === 'prefix' && prefix.length > 0) {
          requestOpts = {
            filters: [{ namePrefix: prefix }],
            optionalServices: BLE_OPTIONAL_SERVICES,
          };
        } else if (activeMode === 'beacons') {
          requestOpts = {
            filters: [
              { services: ['0000feaa-0000-1000-8000-00805f9b34fb'] },
              { services: ['0000fe9a-0000-1000-8000-00805f9b34fb'] },
              { services: ['device_information'] },
              { services: ['battery_service'] },
              { services: ['generic_access'] },
              { services: ['heart_rate'] },
              { namePrefix: 'ESP' },
              { namePrefix: 'Beacon' },
              { namePrefix: 'iBeacon' },
              { namePrefix: 'Indoor' },
              { namePrefix: 'Nordic' },
              { namePrefix: 'nRF' },
              { namePrefix: 'HM' },
              { namePrefix: 'JDY' },
            ],
            optionalServices: BLE_OPTIONAL_SERVICES,
          };
        } else {
          requestOpts = {
            acceptAllDevices: true,
            optionalServices: BLE_OPTIONAL_SERVICES,
          };
        }

        const device = await nav.bluetooth.requestDevice(requestOpts);
        await hydrateBleDeviceInfo(device);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.toLowerCase().includes('cancel')) {
          setBleStatusNote('Scan cancelled. Try "All Nearby Devices" if your beacon was hidden.');
        } else {
          setBleState('denied');
          setBleStatusNote('Bluetooth permission declined or unavailable.');
          setBleSuggestionDismissed(false);
        }
      } finally {
        setBleBusy(false);
      }
    },
    [bleScanMode, bleNamePrefix, hydrateBleDeviceInfo]
  );

  const refreshHardwareBle = useCallback(async () => {
    const nav =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { bluetooth?: WebBluetoothNavigatorLike })
        : null;
    if (!nav?.bluetooth) {
      setBleState('unsupported');
      return;
    }

    setBleBusy(true);
    setBleStatusNote('Refreshing Bluetooth devices & signal...');
    try {
      if (bleDeviceRef.current) {
        await hydrateBleDeviceInfo(bleDeviceRef.current);
      } else if (typeof nav.bluetooth.getDevices === 'function') {
        const saved = await nav.bluetooth.getDevices();
        setBleKnownDevices(
          saved.map((d) => ({
            id: d.id,
            displayName: formatCleanBleName(d.name, { id: d.id }),
            rawName: d.name || '',
            manufacturer: null,
            model: null,
            batteryPct: null,
            rssi: null,
            connected: Boolean(d.gatt?.connected),
            lastUpdated: 'Refreshed',
          }))
        );
        if (saved.length > 0) {
          await hydrateBleDeviceInfo(saved[0]);
        } else {
          setIsBleModalOpen(true);
          setBleStatusNote('No paired device yet. Select a filter and scan.');
        }
      } else {
        setIsBleModalOpen(true);
        setBleStatusNote('Select a filter and scan for BLE beacons.');
      }
    } catch {
      setBleStatusNote('Could not refresh device. Try Re-scanning.');
    } finally {
      setBleBusy(false);
    }
  }, [hydrateBleDeviceInfo]);

  const disconnectHardwareBle = useCallback(() => {
    if (bleAdvCleanupRef.current) {
      bleAdvCleanupRef.current();
      bleAdvCleanupRef.current = null;
    }
    try {
      if (bleDeviceRef.current?.gatt?.connected) {
        bleDeviceRef.current.gatt.disconnect();
      }
    } catch {
      // Ignore disconnect errors
    }
    bleDeviceRef.current = null;
    setBlePairedDevice(null);
    setBleDeviceName(null);
    setBleCustomAlias('');
    setBleState('available');
    setBleStatusNote('Disconnected.');
  }, []);

  useEffect(() => {
    return () => {
      if (bleAdvCleanupRef.current) {
        bleAdvCleanupRef.current();
      }
    };
  }, []);

  // Evaluator Live Simulation Mode loop:
  // Walks smoothly along a dedicated wall-free A* polyline (independent of motion sensor route locks),
  // updates PDR steps/heading, synthesizes noisy RSSI across 4 BLE beacons, and runs 1D Kalman + trilateration.
  useEffect(() => {
    if (!isSimulating) return;

    const runSimTick = () => {
      const curPose = userPoseRef.current;
      const rt = simRuntimeRef.current;
      let nextX = curPose.x;
      let nextY = curPose.y;
      let nextHeading = curPose.heading;
      let addedSteps = 0;
      let addedMeters = 0;

      const target = activeTargetRef.current;

      if (!target) {
        applySimTarget(pickNextSimTarget(false));
      } else {
        const distToGoal = Math.hypot(target.coords.x - curPose.x, target.coords.y - curPose.y);
        if (distToGoal < 1.1) {
          rt.dwellTicks += 1;
          if (rt.dwellTicks >= 4) {
            rt.dwellTicks = 0;
            applySimTarget(pickNextSimTarget(true));
          }
        } else {
          rt.dwellTicks = 0;
          const goalShifted =
            Math.hypot(target.coords.x - rt.routeGoalX, target.coords.y - rt.routeGoalY) > 0.75;
          const needsRebuild =
            rt.routeTargetId !== target.id ||
            rt.routeCoords.length < 2 ||
            rt.segIndex >= rt.routeCoords.length - 1 ||
            goalShifted;

          if (needsRebuild) {
            const solved =
              findWallFreePath({ x: curPose.x, y: curPose.y }, target.coords) ||
              activeRouteRef.current;
            if (solved && solved.pathCoordinates.length >= 2) {
              rt.routeTargetId = target.id;
              rt.routeGoalX = target.coords.x;
              rt.routeGoalY = target.coords.y;
              rt.routeCoords = solved.pathCoordinates;
              rt.segIndex = 0;
            }
          }

          if (rt.routeCoords.length >= 2) {
            let moveBudget = 0.34; // ~1.5 m/s natural indoor walking speed at 220ms tick
            let cx = curPose.x;
            let cy = curPose.y;
            let lastDx = 0;
            let lastDy = 0;

            while (moveBudget > 0.005 && rt.segIndex < rt.routeCoords.length - 1) {
              const nextWp = rt.routeCoords[rt.segIndex + 1];
              const dx = nextWp.x - cx;
              const dy = nextWp.y - cy;
              const segRemaining = Math.hypot(dx, dy);

              if (segRemaining < 0.06) {
                cx = nextWp.x;
                cy = nextWp.y;
                rt.segIndex += 1;
                continue;
              }

              const step = Math.min(moveBudget, segRemaining);
              const vx = (dx / segRemaining) * step;
              const vy = (dy / segRemaining) * step;
              lastDx = dx;
              lastDy = dy;

              const resolved = resolveWallCollision(cx, cy, vx, vy);
              const moved = Math.hypot(resolved.x - cx, resolved.y - cy);
              if (moved >= 0.04) {
                cx = resolved.x;
                cy = resolved.y;
                moveBudget -= moved;
              } else {
                // Follow verified wall-free A* waypoint cleanly so door jambs never freeze simulation
                cx = cx + vx;
                cy = cy + vy;
                moveBudget -= step;
              }

              if (Math.hypot(nextWp.x - cx, nextWp.y - cy) < 0.14) {
                rt.segIndex += 1;
              }
            }

            const totalMoved = Math.hypot(cx - curPose.x, cy - curPose.y);
            if (totalMoved > 0.01) {
              nextX = Number(cx.toFixed(2));
              nextY = Number(cy.toFixed(2));
              addedMeters = totalMoved;
              rt.strideAccumMeters += totalMoved;
              while (rt.strideAccumMeters >= 0.68) {
                addedSteps += 1;
                rt.strideAccumMeters -= 0.68;
              }
            } else {
              // Force path refresh on next tick if unexpected blockage occurred
              rt.routeTargetId = null;
            }

            if (Math.hypot(lastDx, lastDy) > 0.001) {
              const angleDeg = Math.round(((Math.atan2(lastDy, lastDx) * 180) / Math.PI + 90 + 360) % 360);
              nextHeading = angleDeg;
              headingRef.current = angleDeg;
              needsCanvasPaintRef.current = true;
            }
          }
        }
      }

      if (addedMeters > 0 || addedSteps > 0 || nextHeading !== curPose.heading) {
        const nextPose: UserPose = {
          ...curPose,
          x: nextX,
          y: nextY,
          heading: nextHeading,
          stepCount: curPose.stepCount + addedSteps,
          totalDistanceMeters: Number((curPose.totalDistanceMeters + addedMeters).toFixed(1)),
          accuracy: 0.75,
        };
        userPoseRef.current = nextPose;
        needsCanvasPaintRef.current = true;
        setUserPose(nextPose);
      }

      // Generate synthetic BLE RSSI with Gaussian noise & pass through 1D Kalman Filter
      const nextBeacons: TelemetryBeaconSnapshot[] = beaconsRef.current.map((b) => {
        const trueDist = Math.max(0.2, Math.hypot(b.x - nextX, b.y - nextY));
        const rawRssi = simulateRawRssi(trueDist, b.txPower, b.pathLossN, 2.8);
        const kalmanOut = updateKalman1D(b.kalmanState, rawRssi);
        const rawDist = rssiToDistance(rawRssi, b.txPower, b.pathLossN);
        const filteredDist = rssiToDistance(kalmanOut.x, b.txPower, b.pathLossN);
        return {
          ...b,
          currentRawRssi: Number(rawRssi.toFixed(1)),
          filteredRssi: Number(kalmanOut.x.toFixed(1)),
          rawDistance: Number(rawDist.toFixed(2)),
          estimatedDistance: Number(filteredDist.toFixed(2)),
          kalmanState: {
            q: kalmanOut.q,
            r: kalmanOut.r,
            p: kalmanOut.p,
            x: kalmanOut.x,
          },
        };
      });

      setBeacons(nextBeacons);

      const nearestThree = [...nextBeacons]
        .sort((a, b) => a.estimatedDistance - b.estimatedDistance)
        .slice(0, 3);

      const kalmanSolved = solveTrilateration(nearestThree);
      const rawSolved = solveTrilateration(
        nearestThree.map((b) => ({ ...b, estimatedDistance: b.rawDistance }))
      );

      if (kalmanSolved) {
        const clampedK = {
          x: Math.max(WORLD_BOUNDS.minX, Math.min(WORLD_BOUNDS.maxX, kalmanSolved.x)),
          y: Math.max(WORLD_BOUNDS.minY, Math.min(WORLD_BOUNDS.maxY, kalmanSolved.y)),
        };
        setKalmanTrilatPose(clampedK);
        setKalmanError(Number(Math.hypot(clampedK.x - nextX, clampedK.y - nextY).toFixed(2)));
      }

      if (rawSolved) {
        const clampedR = {
          x: Math.max(WORLD_BOUNDS.minX - 1.5, Math.min(WORLD_BOUNDS.maxX + 1.5, rawSolved.x)),
          y: Math.max(WORLD_BOUNDS.minY - 1.5, Math.min(WORLD_BOUNDS.maxY + 1.5, rawSolved.y)),
        };
        setRawTrilatPose(clampedR);
        setRawJitterError(Number(Math.hypot(clampedR.x - nextX, clampedR.y - nextY).toFixed(2)));
      }
    };

    runSimTick();
    const timer = window.setInterval(runSimTick, 220);
    return () => window.clearInterval(timer);
  }, [isSimulating, applySimTarget, pickNextSimTarget]);

  // Demo bots ambient idle motion (paused automatically when demo bots are hidden)
  useEffect(() => {
    if (!showDemoBots) return;
    const bases = [
      { x: 26.0, y: 20.0 },
      { x: 6.0, y: 5.0 },
      { x: 26.0, y: 5.0 },
      { x: 6.0, y: 20.0 },
    ];
    const interval = window.setInterval(() => {
      const now = Date.now();
      setPeers((prev) =>
        prev.map((peer, idx) => {
          const angle = now / 1400 + idx * 1.5;
          const b = bases[idx] || { x: peer.x, y: peer.y };
          return {
            ...peer,
            x: Number((b.x + Math.sin(angle) * 0.45).toFixed(2)),
            y: Number((b.y + Math.cos(angle) * 0.45).toFixed(2)),
            lastUpdated: 'Live',
          };
        })
      );
    }, 850);
    return () => window.clearInterval(interval);
  }, [showDemoBots]);

  const handleOrientation = useCallback((e: DeviceOrientationEvent) => {
    const compass = (e as unknown as { webkitCompassHeading?: number }).webkitCompassHeading;
    const screenAngle =
      typeof window !== 'undefined' && window.screen?.orientation
        ? window.screen.orientation.angle || 0
        : 0;

    let rawHeading: number | null = null;
    if (compass !== undefined && compass !== null && !Number.isNaN(compass)) {
      rawHeading = (compass + screenAngle + 360) % 360;
    } else if (e.alpha !== null && !Number.isNaN(e.alpha)) {
      rawHeading = (360 - e.alpha + screenAngle + 360) % 360;
    }

    if (rawHeading === null) return;
    rawHeadingRef.current = rawHeading;

    const calibrated = (rawHeading - headingOffsetRef.current + 360) % 360;
    const smoothed = smoothHeadingDegrees(headingRef.current, calibrated, 0.48);
    headingRef.current = smoothed;
    // Repaint heading cone on canvas immediately at full sensor rate with zero React overhead
    needsCanvasPaintRef.current = true;

    const now = performance.now();
    if (now - lastHeadingSyncRef.current >= 140) {
      lastHeadingSyncRef.current = now;
      const rounded = Math.round(smoothed);
      setUserPose((prev) => {
        let diff = Math.abs(prev.heading - rounded);
        if (diff > 180) diff = 360 - diff;
        return diff >= 4 ? { ...prev, heading: rounded } : prev;
      });
    }
  }, []);

  const handleMotion = useCallback(
    (e: DeviceMotionEvent) => {
      const accG = e.accelerationIncludingGravity;
      const accLin = e.acceleration;
      if (!accG && !accLin) return;

      const ax = accG?.x ?? 0;
      const ay = accG?.y ?? 0;
      const az = accG?.z ?? 0;

      const result = stepDetectorRef.current.processSample({
        ax,
        ay,
        az,
        linAx: accLin?.x ?? null,
        linAy: accLin?.y ?? null,
        linAz: accLin?.z ?? null,
        rotAlpha: e.rotationRate?.alpha ?? null,
        rotBeta: e.rotationRate?.beta ?? null,
        rotGamma: e.rotationRate?.gamma ?? null,
        timestampMs: performance.now(),
      });

      if (result.stepDetected) {
        stepForward(result.stepLengthMeters);
      } else if (result.shakeRejected) {
        setSensorStatusMessage((cur) => (cur === 'Shake Ignored' ? cur : 'Shake Ignored'));
        if (shakeHintTimerRef.current) {
          window.clearTimeout(shakeHintTimerRef.current);
        }
        shakeHintTimerRef.current = window.setTimeout(() => {
          setSensorStatusMessage('Motion Active');
        }, 900);
      }
    },
    [stepForward]
  );

  const alignPhoneHeadingToMap = useCallback(() => {
    if (rawHeadingRef.current !== null) {
      headingOffsetRef.current = rawHeadingRef.current;
    }
    headingRef.current = 0;
    setUserPose((prev) => ({ ...prev, heading: 0 }));
    setSensorStatusMessage('Aligned');
    window.setTimeout(() => {
      setSensorStatusMessage((cur) => (cur === 'Aligned' ? 'Motion Active' : cur));
    }, 1100);
  }, []);

  const attachMotionListeners = useCallback(() => {
    if (sensorCleanupRef.current) {
      sensorCleanupRef.current();
      sensorCleanupRef.current = null;
    }

    stepDetectorRef.current.reset();

    let hasAbsoluteOrientation = false;
    const onAbsOrientation = (e: Event) => {
      const de = e as DeviceOrientationEvent;
      if (de.alpha !== null && !Number.isNaN(de.alpha)) {
        hasAbsoluteOrientation = true;
      }
      handleOrientation(de);
    };
    const onOrientation = (e: DeviceOrientationEvent) => {
      const compass = (e as unknown as { webkitCompassHeading?: number }).webkitCompassHeading;
      if (
        !hasAbsoluteOrientation ||
        (compass !== undefined && compass !== null)
      ) {
        handleOrientation(e);
      }
    };

    window.addEventListener('deviceorientationabsolute', onAbsOrientation);
    window.addEventListener('deviceorientation', onOrientation);
    window.addEventListener('devicemotion', handleMotion);

    sensorCleanupRef.current = () => {
      window.removeEventListener('deviceorientationabsolute', onAbsOrientation);
      window.removeEventListener('deviceorientation', onOrientation);
      window.removeEventListener('devicemotion', handleMotion);
    };

    setMotionSensorsActive(true);
    setSensorStatusMessage('Motion Active');
  }, [handleOrientation, handleMotion]);

  const detachMotionListeners = useCallback(() => {
    if (sensorCleanupRef.current) {
      sensorCleanupRef.current();
      sensorCleanupRef.current = null;
    }
    if (shakeHintTimerRef.current) {
      window.clearTimeout(shakeHintTimerRef.current);
      shakeHintTimerRef.current = null;
    }
    stepDetectorRef.current.reset();
    setMotionSensorsActive(false);
    setSensorStatusMessage('Enable Motion');
  }, []);

  const requestSensorAccess = useCallback(async () => {
    try {
      const reqOri = (
        DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> }
      )?.requestPermission;
      const reqMot = (
        DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> }
      )?.requestPermission;

      const oriPromise = typeof reqOri === 'function' ? reqOri() : Promise.resolve('granted');
      const motPromise = typeof reqMot === 'function' ? reqMot() : Promise.resolve('granted');

      const [oriPerm, motPerm] = await Promise.all([oriPromise, motPromise]);
      if (oriPerm !== 'granted' || motPerm !== 'granted') {
        setMotionSensorsActive(false);
        setSensorStatusMessage('Permission Denied');
        return;
      }

      attachMotionListeners();
    } catch {
      setMotionSensorsActive(false);
      setSensorStatusMessage('Permission Denied');
    }
  }, [attachMotionListeners]);

  const toggleMotionSensors = useCallback(async () => {
    if (motionSensorsActive) {
      detachMotionListeners();
      return;
    }
    await requestSensorAccess();
  }, [motionSensorsActive, detachMotionListeners, requestSensorAccess]);

  useEffect(() => {
    const needsExplicitPrompt =
      typeof (DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> })
        ?.requestPermission === 'function' ||
      typeof (DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> })
        ?.requestPermission === 'function';

    if (!needsExplicitPrompt) {
      attachMotionListeners();
    }

    return () => {
      if (sensorCleanupRef.current) {
        sensorCleanupRef.current();
      }
      if (shakeHintTimerRef.current) {
        window.clearTimeout(shakeHintTimerRef.current);
      }
    };
  }, [attachMotionListeners]);

  const canvasStateRef = useRef({
    is25DMode,
    labelMode,
    selectedInspectId,
    activeClusterPopover,
    activeRoute,
    displayedDemoBots,
    liveUsers,
    presenceProfile,
    avatarUrl: currentUser.avatarUrl,
    targetPeerId,
    targetLiveUserId,
    targetRoomId,
    activeTarget,
    isSimulating,
    isTelemetryOpen,
    beacons,
    rawTrilatPose,
    kalmanTrilatPose,
  });

  canvasStateRef.current = {
    is25DMode,
    labelMode,
    selectedInspectId,
    activeClusterPopover,
    activeRoute,
    displayedDemoBots,
    liveUsers,
    presenceProfile,
    avatarUrl: currentUser.avatarUrl,
    targetPeerId,
    targetLiveUserId,
    targetRoomId,
    activeTarget,
    isSimulating,
    isTelemetryOpen,
    beacons,
    rawTrilatPose,
    kalmanTrilatPose,
  };

  useEffect(() => {
    needsCanvasPaintRef.current = true;
  }, [
    viewportSize,
    is25DMode,
    labelMode,
    selectedInspectId,
    activeClusterPopover,
    userPose,
    activeRoute,
    displayedDemoBots,
    liveUsers,
    presenceProfile,
    currentUser.avatarUrl,
    avatarLoadTick,
    targetPeerId,
    targetLiveUserId,
    targetRoomId,
    activeTarget,
    isSimulating,
    isTelemetryOpen,
    beacons,
    rawTrilatPose,
    kalmanTrilatPose,
  ]);

  // Persistent 60fps Ref-Driven Canvas Engine + Offscreen Static Architectural Blueprint Cache
  useEffect(() => {
    let rafId = 0;

    const ensureStaticLayer = (
      viewW: number,
      viewH: number,
      dpr: number,
      scale: number,
      panX: number,
      panY: number,
      is25D: boolean,
      activeRoomId: string | null
    ): { canvas: HTMLCanvasElement; occupiedRoomLabels: LabelRect[] } => {
      const cacheKey = `${viewW}|${viewH}|${dpr}|${scale.toFixed(3)}|${panX.toFixed(2)}|${panY.toFixed(2)}|${is25D ? 1 : 0}|${activeRoomId ?? ''}`;
      if (staticLayerCanvasRef.current && staticCacheKeyRef.current === cacheKey) {
        return {
          canvas: staticLayerCanvasRef.current,
          occupiedRoomLabels: staticOccupiedLabelsRef.current,
        };
      }

      if (!staticLayerCanvasRef.current) {
        staticLayerCanvasRef.current = document.createElement('canvas');
      }
      const offCanvas = staticLayerCanvasRef.current;
      const backingW = Math.round(viewW * dpr);
      const backingH = Math.round(viewH * dpr);
      if (offCanvas.width !== backingW || offCanvas.height !== backingH) {
        offCanvas.width = backingW;
        offCanvas.height = backingH;
      }

      const octx = offCanvas.getContext('2d');
      const occupiedLabels: LabelRect[] = [];
      if (!octx) {
        staticCacheKeyRef.current = cacheKey;
        staticOccupiedLabelsRef.current = occupiedLabels;
        return { canvas: offCanvas, occupiedRoomLabels: occupiedLabels };
      }

      octx.save();
      octx.scale(dpr, dpr);
      octx.clearRect(0, 0, viewW, viewH);

      const wx = (mx: number) => panX + mx * scale;
      const wy = (my: number) => panY + my * scale;
      const labelYScale = is25D ? 1.132 : 1;

      const bx = wx(WORLD_BOUNDS.minX);
      const by = wy(WORLD_BOUNDS.minY);
      const bw = WORLD_BOUNDS.width * scale;
      const bh = WORLD_BOUNDS.height * scale;

      // Subtle building architectural floor elevation shadow (cached once per camera change)
      octx.save();
      octx.shadowColor = 'rgba(0, 0, 0, 0.72)';
      octx.shadowBlur = is25D ? 48 : 36;
      octx.shadowOffsetY = is25D ? 22 : 12;
      octx.fillStyle = '#0B111C';
      octx.beginPath();
      octx.roundRect(bx, by, bw, bh, 4);
      octx.fill();
      octx.restore();

      const drawRoomMicroIcon = (roomId: string, cx: number, cy: number, color: string) => {
        octx.save();
        octx.translate(cx, cy);
        octx.scale(1, labelYScale);
        octx.strokeStyle = color;
        octx.fillStyle = color;
        octx.lineWidth = 1.25;
        octx.lineCap = 'round';
        octx.lineJoin = 'round';

        if (roomId === 'room_101') {
          octx.beginPath();
          octx.moveTo(-2, -4.5);
          octx.lineTo(2, -4.5);
          octx.moveTo(-1.3, -4.5);
          octx.lineTo(-1.3, -1.5);
          octx.lineTo(-4.2, 3.8);
          octx.lineTo(4.2, 3.8);
          octx.lineTo(1.3, -1.5);
          octx.lineTo(1.3, -4.5);
          octx.stroke();
        } else if (roomId === 'room_105') {
          octx.strokeRect(-4.5, -4, 9, 3.2);
          octx.strokeRect(-4.5, 0.8, 9, 3.2);
          octx.fillRect(-3, -2.8, 1.4, 1);
          octx.fillRect(-3, 2, 1.4, 1);
        } else if (roomId === 'room_102') {
          octx.strokeRect(-4.5, -4, 9, 5.6);
          octx.beginPath();
          octx.moveTo(0, 1.6);
          octx.lineTo(0, 4.2);
          octx.moveTo(-2.5, 4.2);
          octx.lineTo(2.5, 4.2);
          octx.stroke();
        } else if (roomId === 'room_103') {
          octx.beginPath();
          octx.roundRect(-4.2, -1.8, 6.4, 5.6, 1.4);
          octx.stroke();
          octx.beginPath();
          octx.arc(2.2, 0.8, 1.8, -Math.PI / 2, Math.PI / 2);
          octx.stroke();
        } else if (roomId === 'room_104') {
          octx.strokeRect(-4.5, -2.2, 9, 6);
          octx.beginPath();
          octx.moveTo(-2, -2.2);
          octx.lineTo(-2, -4);
          octx.lineTo(2, -4);
          octx.lineTo(2, -2.2);
          octx.stroke();
        }
        octx.restore();
      };

      // 2. Walkable Corridors & Main Concourse Pavement
      octx.save();
      octx.beginPath();
      octx.rect(bx, by, bw, bh);
      octx.clip();

      octx.fillStyle = '#182235';
      octx.fillRect(bx, by, bw, bh);

      octx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
      octx.lineWidth = 1;
      for (let mx = WORLD_BOUNDS.minX; mx <= WORLD_BOUNDS.maxX; mx += 2) {
        const px = wx(mx);
        octx.beginPath();
        octx.moveTo(px, by);
        octx.lineTo(px, by + bh);
        octx.stroke();
      }
      for (let my = WORLD_BOUNDS.minY; my <= WORLD_BOUNDS.maxY; my += 2) {
        const py = wy(my);
        octx.beginPath();
        octx.moveTo(bx, py);
        octx.lineTo(bx + bw, py);
        octx.stroke();
      }

      octx.strokeStyle = 'rgba(148, 163, 184, 0.13)';
      octx.lineWidth = Math.max(1, scale * 0.04);
      octx.setLineDash([6, 8]);
      octx.beginPath();
      octx.moveTo(wx(2.0), wy(12.5));
      octx.lineTo(wx(13.0), wy(12.5));
      octx.moveTo(wx(19.0), wy(12.5));
      octx.lineTo(wx(30.0), wy(12.5));
      octx.moveTo(wx(16.0), wy(4.8));
      octx.lineTo(wx(16.0), wy(10.0));
      octx.moveTo(wx(16.0), wy(15.0));
      octx.lineTo(wx(16.0), wy(23.0));
      octx.stroke();
      octx.setLineDash([]);

      if (scale >= 11) {
        const hallFont = Math.max(8, Math.min(10.5, scale * 0.31));
        octx.fillStyle = 'rgba(148, 163, 184, 0.44)';
        octx.font = `600 ${hallFont}px "JetBrains Mono", monospace`;
        octx.textAlign = 'center';
        const drawHallLabel = (text: string, mx: number, my: number) => {
          octx.save();
          octx.translate(wx(mx), wy(my));
          octx.scale(1, labelYScale);
          octx.fillText(text, 0, 0);
          octx.restore();
        };
        drawHallLabel('NORTH CORRIDOR', 16.0, 7.1);
        drawHallLabel('SOUTH LOBBY', 16.0, 21.8);
        drawHallLabel('WEST CONCOURSE', 7.0, 14.3);
        drawHallLabel('EAST CONCOURSE', 25.0, 14.3);
        octx.textAlign = 'left';
      }

      // 3. Enclosed Rooms, Distinct Functional Ambient Tints, CAD Fixtures & Micro-Icon Badges
      const ROOM_ACCENTS: Record<string, { fill: string; badgeBg: string; stroke: string }> = {
        room_101: {
          fill: 'rgba(14, 165, 233, 0.085)',
          badgeBg: 'rgba(56, 189, 248, 0.14)',
          stroke: '#38BDF8',
        },
        room_105: {
          fill: 'rgba(16, 185, 129, 0.085)',
          badgeBg: 'rgba(52, 211, 153, 0.14)',
          stroke: '#34D399',
        },
        room_102: {
          fill: 'rgba(139, 92, 246, 0.08)',
          badgeBg: 'rgba(167, 139, 250, 0.14)',
          stroke: '#A78BFA',
        },
        room_103: {
          fill: 'rgba(245, 158, 11, 0.08)',
          badgeBg: 'rgba(251, 191, 36, 0.14)',
          stroke: '#FBBF24',
        },
        room_104: {
          fill: 'rgba(234, 179, 8, 0.065)',
          badgeBg: 'rgba(250, 204, 21, 0.12)',
          stroke: '#FACC15',
        },
      };

      FLOOR_ROOMS.forEach((r) => {
        const rx = wx(r.x);
        const ry = wy(r.y);
        const rw = r.w * scale;
        const rh = r.h * scale;
        const isRoomTarget = activeRoomId === r.id;
        const isAtrium = r.id === 'corr_center';

        octx.fillStyle = isAtrium ? '#152136' : '#0F1624';
        octx.fillRect(rx, ry, rw, rh);

        const accent = ROOM_ACCENTS[r.id];
        if (isRoomTarget) {
          octx.fillStyle = 'rgba(56, 189, 248, 0.15)';
          octx.fillRect(rx, ry, rw, rh);
        } else if (accent) {
          octx.fillStyle = accent.fill;
          octx.fillRect(rx, ry, rw, rh);
        }

        if (isAtrium) {
          const atriumGlow = octx.createRadialGradient(
            wx(16.0),
            wy(12.5),
            0,
            wx(16.0),
            wy(12.5),
            Math.max(rw, rh) * 0.62
          );
          atriumGlow.addColorStop(0, 'rgba(56, 189, 248, 0.13)');
          atriumGlow.addColorStop(1, 'rgba(56, 189, 248, 0)');
          octx.fillStyle = atriumGlow;
          octx.fillRect(rx, ry, rw, rh);
        }

        octx.strokeStyle = 'rgba(148, 163, 184, 0.15)';
        octx.fillStyle = 'rgba(148, 163, 184, 0.045)';
        octx.lineWidth = Math.max(1, scale * 0.04);

        if (r.id === 'room_101') {
          octx.fillRect(wx(2.0), wy(3.3), 2.3 * scale, 1.05 * scale);
          octx.strokeRect(wx(2.0), wy(3.3), 2.3 * scale, 1.05 * scale);
          octx.fillRect(wx(2.0), wy(5.7), 2.3 * scale, 1.05 * scale);
          octx.strokeRect(wx(2.0), wy(5.7), 2.3 * scale, 1.05 * scale);
          octx.fillRect(wx(8.2), wy(1.7), 2.0 * scale, 1.15 * scale);
          octx.strokeRect(wx(8.2), wy(1.7), 2.0 * scale, 1.15 * scale);
        } else if (r.id === 'room_102') {
          octx.beginPath();
          octx.roundRect(wx(24.0), wy(6.1), 4.6 * scale, 1.55 * scale, 0.72 * scale);
          octx.fill();
          octx.stroke();
          for (let cx = 24.7; cx <= 28.0; cx += 1.1) {
            octx.beginPath();
            octx.arc(wx(cx), wy(5.85), 0.16 * scale, 0, Math.PI * 2);
            octx.arc(wx(cx), wy(7.9), 0.16 * scale, 0, Math.PI * 2);
            octx.stroke();
          }
        } else if (r.id === 'room_105') {
          for (const sx of [13.9, 15.5, 17.1]) {
            octx.fillRect(wx(sx), wy(1.35), 1.0 * scale, 0.58 * scale);
            octx.strokeRect(wx(sx), wy(1.35), 1.0 * scale, 0.58 * scale);
            if (scale >= 14) {
              octx.fillStyle = 'rgba(52, 211, 153, 0.7)';
              octx.fillRect(wx(sx + 0.18), wy(1.56), 0.15 * scale, 0.15 * scale);
              octx.fillStyle = 'rgba(148, 163, 184, 0.045)';
            }
          }
        } else if (r.id === 'room_103') {
          for (const [tx, ty] of [
            [2.7, 19.0],
            [2.7, 22.0],
            [8.4, 22.1],
          ]) {
            octx.beginPath();
            octx.arc(wx(tx), wy(ty), 0.66 * scale, 0, Math.PI * 2);
            octx.fill();
            octx.stroke();
          }
        } else if (r.id === 'room_104') {
          octx.fillRect(wx(28.5), wy(18.2), 1.5 * scale, 4.0 * scale);
          octx.strokeRect(wx(28.5), wy(18.2), 1.5 * scale, 4.0 * scale);
          octx.beginPath();
          octx.arc(wx(23.3), wy(22.1), 0.62 * scale, 0, Math.PI * 2);
          octx.fill();
          octx.stroke();
        } else if (isAtrium) {
          octx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
          octx.beginPath();
          octx.arc(wx(16.0), wy(12.5), 2.15 * scale, 0, Math.PI * 2);
          octx.stroke();
          octx.beginPath();
          octx.arc(wx(16.0), wy(12.5), 1.35 * scale, 0, Math.PI * 2);
          octx.stroke();

          for (const [colX, colY] of [
            [13.45, 10.45],
            [18.25, 10.45],
            [13.45, 14.25],
            [18.25, 14.25],
          ]) {
            octx.fillStyle = 'rgba(148, 163, 184, 0.32)';
            octx.fillRect(wx(colX), wy(colY), 0.3 * scale, 0.3 * scale);
          }
        }

        if (isRoomTarget) {
          octx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
          octx.lineWidth = 1.8;
          octx.strokeRect(rx + 1, ry + 1, rw - 2, rh - 2);
        }

        const labelPadX = Math.max(7, scale * 0.42);
        const showIconBadge = !isAtrium && scale >= 15 && rw >= 95;
        const badgeSize = showIconBadge ? 18 : 0;
        const badgeGap = showIconBadge ? 7 : 0;
        const textStartX = rx + labelPadX + badgeSize + badgeGap;
        const maxLabelW = Math.max(24, rw - labelPadX * 2 - badgeSize - badgeGap);
        const baseLabelFont = Math.max(9.5, Math.min(13, scale * 0.41));
        const codeFontSize = Math.max(8, Math.min(10, scale * 0.3));

        if (isAtrium) {
          const atriumFont = Math.max(8, Math.min(10, scale * 0.31));
          octx.font = `700 ${atriumFont}px "JetBrains Mono", monospace`;
          const atriumTitle = 'CENTRAL ATRIUM';
          const tw = octx.measureText(atriumTitle).width;
          const tx = rx + rw / 2;
          const ty = ry + Math.max(13, scale * 0.54);
          octx.fillStyle = 'rgba(148, 163, 184, 0.78)';
          octx.textAlign = 'center';
          octx.save();
          octx.translate(tx, ty);
          octx.scale(1, labelYScale);
          octx.fillText(atriumTitle, 0, 0, maxLabelW);
          octx.restore();
          octx.textAlign = 'left';
          occupiedLabels.push({
            x: tx - Math.min(tw, maxLabelW) / 2 - 2,
            y: ty - atriumFont,
            w: Math.min(tw, maxLabelW) + 4,
            h: atriumFont + 4,
          });
        } else {
          const labelPadY =
            r.id === 'room_105'
              ? Math.max(24, scale * 1.38)
              : Math.max(16, scale * 0.8);
          octx.font = `600 ${baseLabelFont}px "Plus Jakarta Sans", system-ui, sans-serif`;

          let lines: string[] = [r.name];
          let actualFont = baseLabelFont;
          const measuredFull = octx.measureText(r.name).width;
          if (measuredFull > maxLabelW) {
            const words = r.name.split(' ');
            if (words.length >= 2 && r.h >= 5) {
              const splitIdx = Math.ceil(words.length / 2);
              const l1 = words.slice(0, splitIdx).join(' ');
              const l2 = words.slice(splitIdx).join(' ');
              const widest = Math.max(octx.measureText(l1).width, octx.measureText(l2).width);
              if (widest > maxLabelW) {
                actualFont = Math.max(8, baseLabelFont * (maxLabelW / widest) * 0.94);
              }
              lines = [l1, l2];
            } else {
              actualFont = Math.max(8, baseLabelFont * (maxLabelW / measuredFull) * 0.94);
            }
          }

          if (showIconBadge && accent) {
            const badgeX = rx + labelPadX;
            const badgeY = ry + labelPadY - actualFont * 0.92;
            octx.fillStyle = accent.badgeBg;
            octx.beginPath();
            octx.roundRect(badgeX, badgeY, badgeSize, badgeSize, 5);
            octx.fill();
            octx.strokeStyle = `${accent.stroke}55`;
            octx.lineWidth = 1;
            octx.stroke();
            drawRoomMicroIcon(r.id, badgeX + badgeSize / 2, badgeY + badgeSize / 2, accent.stroke);
          }

          octx.fillStyle = isRoomTarget ? '#7DD3FC' : '#E2E8F0';
          octx.font = `600 ${actualFont}px "Plus Jakarta Sans", system-ui, sans-serif`;

          let maxLineW = 0;
          lines.forEach((line, idx) => {
            const ly = ry + labelPadY + idx * (actualFont + 2);
            octx.save();
            octx.translate(textStartX, ly);
            octx.scale(1, labelYScale);
            octx.fillText(line, 0, 0, maxLabelW);
            octx.restore();
            maxLineW = Math.max(maxLineW, Math.min(maxLabelW, octx.measureText(line).width));
          });

          const code = ROOM_CODES[r.id];
          let totalTextH = lines.length * (actualFont + 2);
          if (code && scale >= 13) {
            octx.fillStyle = '#64748B';
            octx.font = `500 ${codeFontSize}px "JetBrains Mono", monospace`;
            const codeY = ry + labelPadY + lines.length * (actualFont + 2) + 2;
            octx.save();
            octx.translate(textStartX, codeY);
            octx.scale(1, labelYScale);
            octx.fillText(`RM ${code}`, 0, 0, maxLabelW);
            octx.restore();
            totalTextH += codeFontSize + 5;
          }

          occupiedLabels.push({
            x: rx + labelPadX - 2,
            y: ry + labelPadY - actualFont - 1,
            w: badgeSize + badgeGap + maxLineW + 6,
            h: Math.max(badgeSize, totalTextH) + 4,
          });
        }
      });

      // 4. Open Doorway Floor Thresholds, Jamb Caps & CAD Door-Swing Arcs
      FLOOR_ROOMS.forEach((r) => {
        const rx = wx(r.x);
        const ry = wy(r.y);
        const rw = r.w * scale;
        const rh = r.h * scale;
        const isAtrium = r.id === 'corr_center';

        r.doors.forEach((d) => {
          const doorLenPx = (d.end - d.start) * scale;
          const swingR = Math.min(doorLenPx * 0.56, scale * 1.18);

          octx.strokeStyle = '#182235';
          octx.lineWidth = Math.max(5, scale * 0.25);
          octx.beginPath();
          if (d.side === 'top') {
            octx.moveTo(wx(r.x + d.start), ry);
            octx.lineTo(wx(r.x + d.end), ry);
          } else if (d.side === 'bottom') {
            octx.moveTo(wx(r.x + d.start), ry + rh);
            octx.lineTo(wx(r.x + d.end), ry + rh);
          } else if (d.side === 'left') {
            octx.moveTo(rx, wy(r.y + d.start));
            octx.lineTo(rx, wy(r.y + d.end));
          } else {
            octx.moveTo(rx + rw, wy(r.y + d.start));
            octx.lineTo(rx + rw, wy(r.y + d.end));
          }
          octx.stroke();

          octx.strokeStyle = isAtrium ? 'rgba(56, 189, 248, 0.45)' : 'rgba(56, 189, 248, 0.34)';
          octx.lineWidth = Math.max(1.2, scale * 0.05);
          octx.setLineDash([4, 4]);
          octx.beginPath();
          if (d.side === 'top') {
            octx.moveTo(wx(r.x + d.start), ry);
            octx.lineTo(wx(r.x + d.end), ry);
          } else if (d.side === 'bottom') {
            octx.moveTo(wx(r.x + d.start), ry + rh);
            octx.lineTo(wx(r.x + d.end), ry + rh);
          } else if (d.side === 'left') {
            octx.moveTo(rx, wy(r.y + d.start));
            octx.lineTo(rx, wy(r.y + d.end));
          } else {
            octx.moveTo(rx + rw, wy(r.y + d.start));
            octx.lineTo(rx + rw, wy(r.y + d.end));
          }
          octx.stroke();
          octx.setLineDash([]);

          if (!isAtrium && scale >= 12) {
            octx.strokeStyle = 'rgba(148, 163, 184, 0.32)';
            octx.lineWidth = 1.15;
            octx.beginPath();
            if (d.side === 'top') {
              const hx = wx(r.x + d.start);
              octx.moveTo(hx, ry);
              octx.lineTo(hx, ry + swingR);
              octx.arc(hx, ry, swingR, Math.PI / 2, 0, true);
            } else if (d.side === 'bottom') {
              const hx = wx(r.x + d.start);
              octx.moveTo(hx, ry + rh);
              octx.lineTo(hx, ry + rh - swingR);
              octx.arc(hx, ry + rh, swingR, -Math.PI / 2, 0, false);
            } else if (d.side === 'left') {
              const hy = wy(r.y + d.start);
              octx.moveTo(rx, hy);
              octx.lineTo(rx + swingR, hy);
              octx.arc(rx, hy, swingR, 0, Math.PI / 2, false);
            } else {
              const hy = wy(r.y + d.start);
              octx.moveTo(rx + rw, hy);
              octx.lineTo(rx + rw - swingR, hy);
              octx.arc(rx + rw, hy, swingR, Math.PI, Math.PI / 2, true);
            }
            octx.stroke();

            octx.fillStyle = '#94A3B8';
            const jSize = 2.6;
            if (d.side === 'top' || d.side === 'bottom') {
              const jy = d.side === 'top' ? ry : ry + rh;
              octx.fillRect(wx(r.x + d.start) - jSize / 2, jy - jSize / 2, jSize, jSize);
              octx.fillRect(wx(r.x + d.end) - jSize / 2, jy - jSize / 2, jSize, jSize);
            } else {
              const jx = d.side === 'left' ? rx : rx + rw;
              octx.fillRect(jx - jSize / 2, wy(r.y + d.start) - jSize / 2, jSize, jSize);
              octx.fillRect(jx - jSize / 2, wy(r.y + d.end) - jSize / 2, jSize, jSize);
            }
          }
        });
      });

      // 5. Crisp Structural Partition Walls + Bevel Highlight
      octx.lineCap = 'square';
      FLOOR_WALL_SEGMENTS.forEach((w, idx) => {
        const isOuter = idx < 4;
        octx.strokeStyle = isOuter ? '#7C93B0' : '#566F91';
        octx.lineWidth = isOuter ? Math.max(3.6, scale * 0.19) : Math.max(2.4, scale * 0.13);
        octx.beginPath();
        octx.moveTo(wx(w.x1), wy(w.y1));
        octx.lineTo(wx(w.x2), wy(w.y2));
        octx.stroke();

        if (scale >= 14) {
          octx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
          octx.lineWidth = 0.8;
          octx.beginPath();
          octx.moveTo(wx(w.x1), wy(w.y1));
          octx.lineTo(wx(w.x2), wy(w.y2));
          octx.stroke();
        }
      });

      octx.restore(); // Release building footprint clip

      // Crisp outer perimeter frame shell + inner architectural bevel
      octx.strokeStyle = '#879DBB';
      octx.lineWidth = Math.max(3.4, scale * 0.18);
      octx.strokeRect(bx, by, bw, bh);
      octx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
      octx.lineWidth = 1;
      octx.strokeRect(bx + 1.5, by + 1.5, Math.max(1, bw - 3), Math.max(1, bh - 3));

      octx.restore();
      staticCacheKeyRef.current = cacheKey;
      staticOccupiedLabelsRef.current = occupiedLabels;
      return { canvas: offCanvas, occupiedRoomLabels: occupiedLabels };
    };

    const drawFrame = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const { width: viewW, height: viewH } = viewportSizeRef.current;
      if (viewW <= 0 || viewH <= 0) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const backingW = Math.round(viewW * dpr);
      const backingH = Math.round(viewH * dpr);
      if (canvas.width !== backingW || canvas.height !== backingH) {
        canvas.width = backingW;
        canvas.height = backingH;
      }

      const st = canvasStateRef.current;
      const { scale, panX, panY } = cameraRef.current;
      const wx = (mx: number) => panX + mx * scale;
      const wy = (my: number) => panY + my * scale;
      const labelYScale = st.is25DMode ? 1.132 : 1;
      const pulseAnim = pulseAnimRef.current;

      // Smoothly interpolate visual user position toward target pose for Apple-Maps-like gliding motion
      const targetUser = userPoseRef.current;
      const visUser = visualUserPoseRef.current;
      const udx = targetUser.x - visUser.x;
      const udy = targetUser.y - visUser.y;
      const uDist = Math.hypot(udx, udy);
      if (uDist > 4.0 || uDist < 0.004) {
        visUser.x = targetUser.x;
        visUser.y = targetUser.y;
      } else {
        visUser.x += udx * 0.28;
        visUser.y += udy * 0.28;
      }

      const { canvas: staticCanvas, occupiedRoomLabels } = ensureStaticLayer(
        viewW,
        viewH,
        dpr,
        scale,
        panX,
        panY,
        st.is25DMode,
        st.targetRoomId
      );

      ctx.save();
      ctx.clearRect(0, 0, backingW, backingH);
      // Fast hardware-accelerated blit of static architectural floor plan (< 0.2ms)
      ctx.drawImage(staticCanvas, 0, 0);
      ctx.scale(dpr, dpr);

      const occupiedLabels: LabelRect[] = occupiedRoomLabels.slice();

      // Dynamic Atrium center BLE signal wave ring
      ctx.strokeStyle = `rgba(56, 189, 248, ${0.24 * (1 - pulseAnim)})`;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(wx(16.0), wy(12.5), (0.9 + pulseAnim * 1.45) * scale, 0, Math.PI * 2);
      ctx.stroke();

      const activeRoute = st.activeRoute;
      const activeTarget = st.activeTarget;
      const isSimulating = st.isSimulating;
      const isTelemetryOpen = st.isTelemetryOpen;
      const hoveredMarkerId = hoveredMarkerIdRef.current;
      if (activeRoute && activeRoute.pathCoordinates.length >= 2) {
        const coords = activeRoute.pathCoordinates;

      // Layer A: Soft luminous outer cyan glow
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
      ctx.lineWidth = Math.max(10.5, scale * 0.44);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(wx(coords[0].x), wy(coords[0].y));
      coords.forEach((c) => ctx.lineTo(wx(c.x), wy(c.y)));
      ctx.stroke();

      // Layer B: Dark contrast casing separating route cleanly from floor geometry
      ctx.strokeStyle = '#070C16';
      ctx.lineWidth = Math.max(5.0, scale * 0.23);
      ctx.beginPath();
      ctx.moveTo(wx(coords[0].x), wy(coords[0].y));
      coords.forEach((c) => ctx.lineTo(wx(c.x), wy(c.y)));
      ctx.stroke();

      // Layer C: Luminous solid core + gentle travelling energy pulse
      ctx.strokeStyle = '#0EA5E9';
      ctx.lineWidth = Math.max(2.8, scale * 0.13);
      ctx.beginPath();
      ctx.moveTo(wx(coords[0].x), wy(coords[0].y));
      coords.forEach((c) => ctx.lineTo(wx(c.x), wy(c.y)));
      ctx.stroke();

      ctx.strokeStyle = '#7DD3FC';
      ctx.lineWidth = Math.max(2.0, scale * 0.09);
      ctx.setLineDash([12, 18]);
      ctx.lineDashOffset = -pulseAnim * 30;
      ctx.beginPath();
      ctx.moveTo(wx(coords[0].x), wy(coords[0].y));
      coords.forEach((c) => ctx.lineTo(wx(c.x), wy(c.y)));
      ctx.stroke();
      ctx.setLineDash([]);

      // Forward sliding directional chevron arrowheads along segments
      const chevronSpacingM = 2.6;
      const chevronSize = Math.max(4.6, Math.min(7.5, scale * 0.23));
      ctx.strokeStyle = '#F0F9FF';
      ctx.lineWidth = Math.max(1.7, scale * 0.075);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      for (let i = 0; i < coords.length - 1; i++) {
        const ax = coords[i].x;
        const ay = coords[i].y;
        const dx = coords[i + 1].x - ax;
        const dy = coords[i + 1].y - ay;
        const segLen = Math.hypot(dx, dy);
        if (segLen < 1.5) continue;

        const angle = Math.atan2(dy, dx);
        const count = Math.max(1, Math.floor(segLen / chevronSpacingM));
        for (let k = 0; k < count; k++) {
          const frac = (k + pulseAnim) / count;
          if (frac <= 0.12 || frac >= 0.9) continue;
          const cx = wx(ax + dx * frac);
          const cy = wy(ay + dy * frac);

          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(angle);
          ctx.beginPath();
          ctx.moveTo(-chevronSize * 0.65, -chevronSize * 0.65);
          ctx.lineTo(chevronSize * 0.45, 0);
          ctx.lineTo(-chevronSize * 0.65, chevronSize * 0.65);
          ctx.stroke();
          ctx.restore();
        }
      }

      // Clean corridor/doorway turn-node joints
      for (let i = 1; i < coords.length - 1; i++) {
        const turnX = wx(coords[i].x);
        const turnY = wy(coords[i].y);
        ctx.fillStyle = '#070C16';
        ctx.beginPath();
        ctx.arc(turnX, turnY, Math.max(3.6, scale * 0.15), 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#7DD3FC';
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }
    }

    // Destination beacon ring (Room or Peer arrival pulse)
    if (activeTarget) {
      const tx = wx(activeTarget.coords.x);
      const ty = wy(activeTarget.coords.y);
      ctx.strokeStyle = activeTarget.isPeer
        ? `rgba(245, 158, 11, ${0.42 * (1 - pulseAnim)})`
        : `rgba(56, 189, 248, ${0.8 * (1 - pulseAnim)})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(tx, ty, 10 + pulseAnim * 20, 0, Math.PI * 2);
      ctx.stroke();

      if (st.targetRoomId && !activeTarget.isPeer) {
        ctx.fillStyle = '#38BDF8';
        ctx.beginPath();
        ctx.arc(tx, ty, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
    }

    // 6.5 Subtle Hardware BLE Beacon Nodes (Always visible for spatial trilateration clarity)
    st.beacons.forEach((b, idx) => {
      const bxPos = wx(b.x);
      const byPos = wy(b.y);
      const dSize = Math.max(4.5, scale * 0.17);
      const beaconPulse = (pulseAnim + idx * 0.25) % 1;

      ctx.strokeStyle = `rgba(56, 189, 248, ${(isSimulating || isTelemetryOpen ? 0.48 : 0.26) * (1 - beaconPulse)})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(bxPos, byPos, dSize + 2 + beaconPulse * (isSimulating ? 15 : 10), 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = '#090E1A';
      ctx.strokeStyle = isSimulating || isTelemetryOpen ? 'rgba(56, 189, 248, 0.9)' : 'rgba(56, 189, 248, 0.55)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(bxPos, byPos - dSize);
      ctx.lineTo(bxPos + dSize, byPos);
      ctx.lineTo(bxPos, byPos + dSize);
      ctx.lineTo(bxPos - dSize, byPos);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#38BDF8';
      ctx.beginPath();
      ctx.arc(bxPos, byPos, 1.8, 0, Math.PI * 2);
      ctx.fill();

      if (scale >= 14) {
        ctx.fillStyle = isSimulating || isTelemetryOpen ? 'rgba(125, 211, 252, 0.9)' : 'rgba(125, 211, 252, 0.55)';
        ctx.font = '600 9px "JetBrains Mono", monospace';
        ctx.save();
        ctx.translate(bxPos + dSize + 4, byPos + 3);
        ctx.scale(1, labelYScale);
        ctx.fillText(b.id, 0, 0);
        ctx.restore();
      }
    });

    // Camera Focus Highlight Ripple when selecting user from list or dropdown
    const focusFx = focusHighlightRef.current;
    if (focusFx) {
      const remainingMs = focusFx.until - Date.now();
      if (remainingMs <= 0) {
        focusHighlightRef.current = null;
      } else {
        const progress = 1 - remainingMs / 1600;
        ctx.strokeStyle = focusFx.color;
        ctx.globalAlpha = Math.max(0, 0.85 * (1 - progress));
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.arc(wx(focusFx.x), wy(focusFx.y), 14 + progress * 34, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // 7. 4-Layer Smart Anti-Clutter User Markers, Micro-Clustering & Collision-Aware Labels
    const pinScale = getAdaptivePinScale(scale);
    const ux = wx(visUser.x);
    const uy = wy(visUser.y);
    const youAvatar = st.avatarUrl
      ? avatarImagesRef.current.get(st.avatarUrl)
      : undefined;
    const youPinR = (youAvatar instanceof HTMLImageElement ? 11.5 : 8.5) * pinScale;
    const isYouHovered = hoveredMarkerId === '__you__' || st.selectedInspectId === '__you__';
    const labelMode = st.labelMode;

    // Smoothly interpolate peer coordinates for 60fps fluid motion when users move
    const lerpPeer = (id: string, tx: number, ty: number) => {
      const prev = visualPeerCoordsRef.current.get(id);
      if (!prev || Math.hypot(tx - prev.x, ty - prev.y) > 4.0) {
        const pt = { x: tx, y: ty };
        visualPeerCoordsRef.current.set(id, pt);
        return pt;
      }
      prev.x += (tx - prev.x) * 0.24;
      prev.y += (ty - prev.y) * 0.24;
      return prev;
    };

    // Collect all remote live users + demo bots into unified SpatialMarkerItem list
    const peerMarkers: SpatialMarkerItem[] = [
      ...st.liveUsers.map((lu) => {
        const vp = lerpPeer(lu.id, lu.x, lu.y);
        return {
          id: lu.id,
          kind: 'live' as const,
          name: lu.name,
          subtitle: `${lu.device} · Live`,
          x: vp.x,
          y: vp.y,
          screenX: wx(vp.x),
          screenY: wy(vp.y),
          color: lu.color,
          avatarUrl: lu.avatarUrl,
          isTarget: st.targetLiveUserId === lu.id,
          isHovered: hoveredMarkerId === lu.id || st.selectedInspectId === lu.id,
          isLive: true,
        };
      }),
      ...st.displayedDemoBots.map((peer) => {
        const vp = lerpPeer(peer.id, peer.x, peer.y);
        return {
          id: peer.id,
          kind: 'demo' as const,
          name: peer.fullName,
          subtitle: `${peer.department} · ${peer.role}`,
          x: vp.x,
          y: vp.y,
          screenX: wx(vp.x),
          screenY: wy(vp.y),
          color: peer.avatarColor,
          avatarUrl: peer.avatarUrl,
          isTarget: st.targetPeerId === peer.id,
          isHovered: hoveredMarkerId === peer.id || st.selectedInspectId === peer.id,
          isLive: false,
        };
      }),
    ];

    if (visualPeerCoordsRef.current.size > peerMarkers.length + 12) {
      const activeIds = new Set(peerMarkers.map((m) => m.id));
      for (const k of visualPeerCoordsRef.current.keys()) {
        if (!activeIds.has(k)) {
          visualPeerCoordsRef.current.delete(k);
        }
      }
    }

    const { clusters, singles } = clusterCrowdedMarkers(peerMarkers, scale);
    renderedClustersRef.current = clusters;

    // Reserve physical pin & cluster pill footprints in occupiedLabels first so labels never sit on pins
    occupiedLabels.push({
      x: ux - youPinR - 2,
      y: uy - youPinR - 2,
      w: (youPinR + 2) * 2,
      h: (youPinR + 2) * 2,
    });

    const singlePinRadii = new Map<string, number>();
    singles.forEach((m) => {
      const hasImg = Boolean(m.avatarUrl && avatarImagesRef.current.get(m.avatarUrl) instanceof HTMLImageElement);
      const baseR = m.isTarget
        ? hasImg
          ? 11.5
          : 8.5
        : m.isHovered
          ? hasImg
            ? 11
            : 8
          : m.isLive
            ? hasImg
              ? 10.5
              : 7.8
            : hasImg
              ? 8.5
              : 5.5;
      const pinR = baseR * pinScale;
      singlePinRadii.set(m.id, pinR);
      occupiedLabels.push({
        x: m.screenX - pinR - 1,
        y: m.screenY - pinR - 1,
        w: (pinR + 1) * 2,
        h: (pinR + 1) * 2,
      });
    });

    const clusterMetrics = clusters.map((c) => {
      const visibleAvatars = Math.min(3, c.members.length);
      const avatarR = 9.5 * pinScale;
      const overlapStep = 11 * pinScale;
      const stackW = avatarR * 2 + Math.max(0, visibleAvatars - 1) * overlapStep;
      const countText = `${c.members.length} users`;
      ctx.font = '700 10.5px "Plus Jakarta Sans", system-ui, sans-serif';
      const countW = ctx.measureText(countText).width;
      const pillH = Math.round(28 * Math.max(0.88, pinScale));
      const pillW = Math.round(8 + stackW + 7 + countW + 10);
      const rect: LabelRect = {
        x: c.screenX - pillW / 2,
        y: c.screenY - pillH / 2,
        w: pillW,
        h: pillH,
      };
      occupiedLabels.push(rect);
      return { cluster: c, visibleAvatars, avatarR, overlapStep, countText, pillW, pillH, rect };
    });

    // Z-Index Label Queue: priority 4 = Active Target, 3 = You, 2 = Hovered/Tapped, 1 = Peers
    interface QueuedLabel {
      priority: number;
      placed: PlacedLabelResult;
      connectorColor: string;
      draw: () => void;
    }
    const labelQueue: QueuedLabel[] = [];

    // Helper: schedule a full name pill label
    const queueFullPillLabel = (
      priority: number,
      anchorX: number,
      anchorY: number,
      pinR: number,
      text: string,
      opts: {
        bg: string;
        border: string;
        textColor: string;
        liveDot?: boolean;
        preferred?: Array<'above' | 'below' | 'right' | 'left'>;
      }
    ) => {
      ctx.font = priority >= 3 ? '700 10.5px "Plus Jakarta Sans", system-ui, sans-serif' : '600 10.5px "Plus Jakarta Sans", system-ui, sans-serif';
      const dotSpace = opts.liveDot ? 11 : 0;
      const boxW = ctx.measureText(text).width + 14 + dotSpace;
      const boxH = 21;
      const placed = placeCollisionAwareLabel(
        anchorX,
        anchorY,
        pinR,
        boxW,
        boxH,
        viewW,
        viewH,
        occupiedLabels,
        opts.preferred ?? ['above', 'below', 'right', 'left']
      );

      labelQueue.push({
        priority,
        placed,
        connectorColor: opts.border,
        draw: () => {
          const { rect } = placed;
          ctx.save();
          ctx.translate(rect.x + rect.w / 2, rect.y + rect.h / 2);
          ctx.scale(1, labelYScale);
          ctx.fillStyle = opts.bg;
          ctx.beginPath();
          ctx.roundRect(-rect.w / 2, -rect.h / 2, rect.w, rect.h, 6);
          ctx.fill();
          ctx.strokeStyle = opts.border;
          ctx.lineWidth = priority >= 3 ? 1.25 : 1;
          ctx.stroke();

          if (opts.liveDot) {
            ctx.fillStyle = '#34D399';
            ctx.beginPath();
            ctx.arc(-rect.w / 2 + 8.5, 0, 2.6, 0, Math.PI * 2);
            ctx.fill();
          }

          ctx.font = priority >= 3 ? '700 10.5px "Plus Jakarta Sans", system-ui, sans-serif' : '600 10.5px "Plus Jakarta Sans", system-ui, sans-serif';
          ctx.fillStyle = opts.textColor;
          ctx.fillText(text, -rect.w / 2 + 7 + dotSpace, -rect.h / 2 + 14);
          ctx.restore();
        },
      });
    };

    // Helper: schedule compact circular Initial Badge (e.g., HT, SJ, EL + tiny emerald LIVE dot)
    const queueInitialBadge = (m: SpatialMarkerItem, pinR: number) => {
      const initials = getPersonInitials(m.name);
      const badgeSize = 20;
      const placed = placeCollisionAwareLabel(
        m.screenX,
        m.screenY,
        pinR,
        badgeSize,
        badgeSize,
        viewW,
        viewH,
        occupiedLabels,
        ['below', 'right', 'above', 'left']
      );

      labelQueue.push({
        priority: 1,
        placed,
        connectorColor: `${m.color}88`,
        draw: () => {
          const { rect } = placed;
          const cx = rect.x + rect.w / 2;
          const cy = rect.y + rect.h / 2;
          const r = badgeSize / 2;

          ctx.save();
          ctx.translate(cx, cy);
          ctx.scale(1, labelYScale);
          ctx.fillStyle = 'rgba(17, 22, 34, 0.94)';
          ctx.beginPath();
          ctx.arc(0, 0, r, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = m.isLive ? m.color : `${m.color}99`;
          ctx.lineWidth = 1.2;
          ctx.stroke();

          ctx.font = '700 8.5px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.fillStyle = '#F8FAFC';
          ctx.fillText(initials, 0, 3);
          ctx.textAlign = 'left';

          if (m.isLive) {
            ctx.fillStyle = '#34D399';
            ctx.beginPath();
            ctx.arc(r * 0.72, -r * 0.72, 2.7, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#0B0F17';
            ctx.lineWidth = 1;
            ctx.stroke();
          }
          ctx.restore();
        },
      });
    };

    // Schedule labels in strict priority order (Active Target > You > Hovered > Peers)
    // 1) Active Target (Priority 4)
    singles
      .filter((m) => m.isTarget)
      .forEach((m) => {
        if (labelMode === 'minimal' && !m.isHovered) return;
        const pinR = singlePinRadii.get(m.id) ?? 9;
        queueFullPillLabel(4, m.screenX, m.screenY, pinR, m.name, {
          bg: 'rgba(17, 22, 34, 0.98)',
          border: m.isLive ? '#34D399' : '#F59E0B',
          textColor: m.isLive ? '#ECFDF5' : '#FDE68A',
          liveDot: m.isLive,
          preferred: ['above', 'below', 'right', 'left'],
        });
      });

    // 2) Current User "You" (Priority 3)
    if (labelMode !== 'minimal' || isYouHovered) {
      const youText = st.presenceProfile ? `You · ${getShortPersonLabel(st.presenceProfile.name)}` : 'You';
      queueFullPillLabel(3, ux, uy, youPinR, youText, {
        bg: 'rgba(30, 58, 138, 0.96)',
        border: 'rgba(147, 197, 253, 0.92)',
        textColor: '#FFFFFF',
        preferred: ['below', 'above', 'left', 'right'],
      });
    }

    // 3) Hovered / Tapped non-target peers (Priority 2)
    singles
      .filter((m) => !m.isTarget && m.isHovered)
      .forEach((m) => {
        const pinR = singlePinRadii.get(m.id) ?? 9;
        queueFullPillLabel(2, m.screenX, m.screenY, pinR, m.name, {
          bg: 'rgba(17, 22, 34, 0.97)',
          border: m.color,
          textColor: '#F8FAFC',
          liveDot: m.isLive,
          preferred: ['above', 'below', 'right', 'left'],
        });
      });

    // 4) Other Peers (Priority 1) — live users before demo bots
    const remainingPeers = singles
      .filter((m) => !m.isTarget && !m.isHovered)
      .sort((a, b) => Number(b.isLive) - Number(a.isLive));

    remainingPeers.forEach((m) => {
      const pinR = singlePinRadii.get(m.id) ?? 7;
      if (labelMode === 'all') {
        queueFullPillLabel(1, m.screenX, m.screenY, pinR, m.isLive ? m.name : getShortPersonLabel(m.name), {
          bg: 'rgba(17, 22, 34, 0.94)',
          border: m.isLive ? `${m.color}CC` : 'rgba(148, 163, 184, 0.45)',
          textColor: m.isLive ? '#F8FAFC' : '#CBD5E1',
          liveDot: m.isLive,
          preferred: ['above', 'below', 'right', 'left'],
        });
      } else if (labelMode === 'auto') {
        queueInitialBadge(m, pinR);
      }
      // In 'minimal' mode: compact avatar dots only
    });

    // --- Paint Pins in Clean Visual Layer Order (Peers -> Hovered -> Clusters -> You -> Active Target) ---
    const drawPeerPin = (m: SpatialMarkerItem) => {
      const pinR = singlePinRadii.get(m.id) ?? 8;
      const img = m.avatarUrl ? avatarImagesRef.current.get(m.avatarUrl) : undefined;

      if (m.isTarget) {
        ctx.strokeStyle = m.isLive ? m.color : `rgba(245, 158, 11, ${0.85 * (1 - pulseAnim)})`;
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.arc(m.screenX, m.screenY, pinR + 2 + pulseAnim * 18, 0, Math.PI * 2);
        ctx.stroke();
      } else if (m.isLive || m.isHovered) {
        ctx.fillStyle = `${m.color}28`;
        ctx.beginPath();
        ctx.arc(m.screenX, m.screenY, pinR + 4.5, 0, Math.PI * 2);
        ctx.fill();
      }

      if (img instanceof HTMLImageElement) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(m.screenX, m.screenY, pinR, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(img, m.screenX - pinR, m.screenY - pinR, pinR * 2, pinR * 2);
        ctx.restore();

        ctx.strokeStyle = m.isTarget ? (m.isLive ? '#FFFFFF' : '#F59E0B') : m.isHovered ? '#FFFFFF' : `${m.color}DD`;
        ctx.lineWidth = m.isTarget ? 2.5 : 1.8;
        ctx.beginPath();
        ctx.arc(m.screenX, m.screenY, pinR, 0, Math.PI * 2);
        ctx.stroke();

        if (m.isTarget) {
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.arc(m.screenX, m.screenY, pinR + 1.5, 0, Math.PI * 2);
          ctx.stroke();
        }
      } else {
        ctx.fillStyle = m.isTarget && !m.isLive ? '#F59E0B' : m.color;
        ctx.beginPath();
        ctx.arc(m.screenX, m.screenY, pinR, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = m.isTarget || m.isLive ? '#FFFFFF' : '#090A0F';
        ctx.lineWidth = m.isTarget || m.isLive ? 2.2 : 1.6;
        ctx.stroke();
      }

      if (m.isLive) {
        ctx.fillStyle = '#34D399';
        ctx.beginPath();
        ctx.arc(m.screenX + pinR * 0.72, m.screenY - pinR * 0.72, 2.8 * pinScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#090A0F';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    };

    // Draw non-focused peer pins first
    singles.filter((m) => !m.isTarget && !m.isHovered).forEach(drawPeerPin);
    singles.filter((m) => !m.isTarget && m.isHovered).forEach(drawPeerPin);

    // Draw Proximity Cluster Pills (stacked mini-avatars + "N users" badge)
    clusterMetrics.forEach(({ cluster, visibleAvatars, avatarR, overlapStep, countText, pillW, pillH }) => {
      const hasAnyLive = cluster.members.some((m) => m.isLive);
      const isClusterOpen = st.activeClusterPopover?.id === cluster.id;
      const isClusterHovered = hoveredMarkerId === cluster.id;

      ctx.save();
      ctx.translate(cluster.screenX, cluster.screenY);
      ctx.scale(1, labelYScale);

      ctx.fillStyle = 'rgba(17, 22, 34, 0.96)';
      ctx.beginPath();
      ctx.roundRect(-pillW / 2, -pillH / 2, pillW, pillH, pillH / 2);
      ctx.fill();

      ctx.strokeStyle = isClusterOpen || isClusterHovered
        ? '#38BDF8'
        : hasAnyLive
          ? 'rgba(52, 211, 153, 0.65)'
          : 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = isClusterOpen ? 1.8 : 1.25;
      ctx.stroke();

      const startAvatarX = -pillW / 2 + 8 + avatarR;
      for (let idx = visibleAvatars - 1; idx >= 0; idx--) {
        const mem = cluster.members[idx];
        const ax = startAvatarX + idx * overlapStep;
        const img = mem.avatarUrl ? avatarImagesRef.current.get(mem.avatarUrl) : undefined;
        if (img instanceof HTMLImageElement) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(ax, 0, avatarR, 0, Math.PI * 2);
          ctx.clip();
          ctx.drawImage(img, ax - avatarR, -avatarR, avatarR * 2, avatarR * 2);
          ctx.restore();
        } else {
          ctx.fillStyle = mem.color;
          ctx.beginPath();
          ctx.arc(ax, 0, avatarR, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.strokeStyle = '#111622';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(ax, 0, avatarR, 0, Math.PI * 2);
        ctx.stroke();
      }

      const textStartX = -pillW / 2 + 8 + avatarR * 2 + Math.max(0, visibleAvatars - 1) * overlapStep + 7;
      ctx.font = '700 10.5px "Plus Jakarta Sans", system-ui, sans-serif';
      ctx.fillStyle = hasAnyLive ? '#ECFDF5' : '#F8FAFC';
      ctx.fillText(countText, textStartX, 3.5);
      ctx.restore();
    });

    // Draw Current User Radar Puck ("You") using instant sensor headingRef.current
    ctx.fillStyle = 'rgba(59, 130, 246, 0.1)';
    ctx.beginPath();
    ctx.arc(ux, uy, targetUser.accuracy * scale, 0, Math.PI * 2);
    ctx.fill();

    const liveHeadingDeg = headingRef.current;
    const headingRad = ((liveHeadingDeg - 90) * Math.PI) / 180;
    const coneRadius = Math.max(40, scale * 1.75);
    const coneGrad = ctx.createRadialGradient(ux, uy, 4, ux, uy, coneRadius);
    coneGrad.addColorStop(0, 'rgba(59, 130, 246, 0.48)');
    coneGrad.addColorStop(1, 'rgba(59, 130, 246, 0.02)');
    ctx.fillStyle = coneGrad;
    ctx.beginPath();
    ctx.moveTo(ux, uy);
    ctx.arc(ux, uy, coneRadius, headingRad - 0.44, headingRad + 0.44);
    ctx.closePath();
    ctx.fill();

    const isWallBlocked = Date.now() < wallHitUntilRef.current;

    ctx.strokeStyle = isWallBlocked
      ? 'rgba(244, 63, 94, 0.9)'
      : `rgba(59, 130, 246, ${0.85 * (1 - pulseAnim)})`;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.arc(ux, uy, youPinR + 1 + pulseAnim * 20, 0, Math.PI * 2);
    ctx.stroke();

    if (youAvatar instanceof HTMLImageElement) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(ux, uy, youPinR, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(youAvatar, ux - youPinR, uy - youPinR, youPinR * 2, youPinR * 2);
      ctx.restore();

      ctx.strokeStyle = isWallBlocked ? '#F43F5E' : '#3B82F6';
      ctx.lineWidth = 2.8;
      ctx.beginPath();
      ctx.arc(ux, uy, youPinR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(ux, uy, youPinR + 1.4, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.fillStyle = isWallBlocked ? '#F43F5E' : '#3B82F6';
      ctx.beginPath();
      ctx.arc(ux, uy, youPinR, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2.4;
      ctx.stroke();
    }

    // Draw Active Target Pin above "You" pin if targeted
    singles.filter((m) => m.isTarget).forEach(drawPeerPin);

    // Paint Connector Hairlines & Labels in ascending priority order (1 -> 2 -> 3 -> 4)
    labelQueue
      .sort((a, b) => a.priority - b.priority)
      .forEach((item) => {
        if (item.placed.needsConnector) {
          ctx.save();
          ctx.strokeStyle = item.connectorColor;
          ctx.globalAlpha = 0.52;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(item.placed.anchorEdgeX, item.placed.anchorEdgeY);
          ctx.lineTo(item.placed.labelEdgeX, item.placed.labelEdgeY);
          ctx.stroke();
          ctx.restore();
        }
        item.draw();
      });

    // 7.7 Raw Jitter vs. 1D Kalman Trilateration Comparison Overlay (Simulation)
    if (isSimulating && st.rawTrilatPose && st.kalmanTrilatPose) {
      const rxRaw = wx(st.rawTrilatPose.x);
      const ryRaw = wy(st.rawTrilatPose.y);
      const kxEst = wx(st.kalmanTrilatPose.x);
      const kyEst = wy(st.kalmanTrilatPose.y);

      ctx.strokeStyle = 'rgba(251, 146, 60, 0.45)';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(rxRaw, ryRaw);
      ctx.lineTo(kxEst, kyEst);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = 'rgba(251, 146, 60, 0.9)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(rxRaw, ryRaw, 4.5, 0, Math.PI * 2);
      ctx.moveTo(rxRaw - 6, ryRaw);
      ctx.lineTo(rxRaw + 6, ryRaw);
      ctx.moveTo(rxRaw, ryRaw - 6);
      ctx.lineTo(rxRaw, ryRaw + 6);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(kxEst, kyEst, 11, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 8. Architectural 5m Scale Bar + North Arrow (bottom-left)
    const scaleX = 16;
    const scaleY = viewH - 16;
    const scaleLen = 5 * scale;
    if (scaleLen <= viewW * 0.45) {
      const northX = scaleX + 7;
      const northY = scaleY - 22;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.fillStyle = 'rgba(56, 189, 248, 0.85)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(northX, northY - 7);
      ctx.lineTo(northX - 4, northY + 2);
      ctx.lineTo(northX, northY);
      ctx.lineTo(northX + 4, northY + 2);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#94A3B8';
      ctx.font = '600 9.5px "JetBrains Mono", monospace';
      ctx.fillText('N', northX + 8, northY + 1);

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(scaleX, scaleY - 4);
      ctx.lineTo(scaleX, scaleY);
      ctx.lineTo(scaleX + scaleLen, scaleY);
      ctx.lineTo(scaleX + scaleLen, scaleY - 4);
      ctx.stroke();
      ctx.fillStyle = '#64748B';
      ctx.font = '500 10px "JetBrains Mono", monospace';
      ctx.fillText('5 m', scaleX + scaleLen + 6, scaleY + 1);
    }

      ctx.restore();
    };

    let lastFrameMs = performance.now();
    const tick = (now: number) => {
      if (!document.hidden) {
        const dt = Math.min(0.05, Math.max(0.005, (now - lastFrameMs) / 1000));
        lastFrameMs = now;
        pulseAnimRef.current = (pulseAnimRef.current + dt * 0.92) % 1;
        needsCanvasPaintRef.current = false;
        drawFrame();
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  // Select cluster, live user, peer, room OR set laptop coordinate from canvas click coordinates (2D & 2.5D raycast safe)
  const selectMapTargetAtClientPoint = useCallback(
    (clientX: number, clientY: number, localOffset?: { x: number; y: number }) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const { width: vw, height: vh } = viewportSizeRef.current;
      const cam = cameraRef.current;
      let screenX: number;
      let screenY: number;
      if (localOffset) {
        screenX = localOffset.x;
        screenY = localOffset.y;
      } else {
        const rect = canvas.getBoundingClientRect();
        screenX = ((clientX - rect.left) / Math.max(1, rect.width)) * vw;
        screenY = ((clientY - rect.top) / Math.max(1, rect.height)) * vh;
      }
      const meterX = (screenX - cam.panX) / cam.scale;
      const meterY = (screenY - cam.panY) / cam.scale;

      if (!isSpotPickerActive) {
        // 1) Check proximity clusters first so tapping a crowded group opens the Cluster Popover
        const hitCluster = renderedClustersRef.current.find(
          (c) => Math.abs(screenX - c.screenX) <= 44 && Math.abs(screenY - c.screenY) <= 22
        );
        if (hitCluster) {
          setActiveClusterPopover(hitCluster);
          setSelectedInspectId(null);
          return;
        }

        setActiveClusterPopover(null);

        const clickedLiveUser = liveUsers.find((u) => Math.hypot(u.x - meterX, u.y - meterY) < 1.8);
        if (clickedLiveUser) {
          setSelectedInspectId(clickedLiveUser.id);
          setTargetLiveUserId(clickedLiveUser.id);
          setTargetPeerId(null);
          setTargetRoomId(null);
          focusHighlightRef.current = {
            x: clickedLiveUser.x,
            y: clickedLiveUser.y,
            color: clickedLiveUser.color,
            until: Date.now() + 950,
          };
          return;
        }

        if (showDemoBots) {
          const clickedPeer = peers.find((p) => Math.hypot(p.x - meterX, p.y - meterY) < 1.8);
          if (clickedPeer) {
            setSelectedInspectId(clickedPeer.id);
            setTargetPeerId(clickedPeer.id);
            setTargetLiveUserId(null);
            setTargetRoomId(null);
            focusHighlightRef.current = {
              x: clickedPeer.x,
              y: clickedPeer.y,
              color: '#F59E0B',
              until: Date.now() + 950,
            };
            return;
          }
        }

        if (Math.hypot(userPoseRef.current.x - meterX, userPoseRef.current.y - meterY) < 1.5) {
          setSelectedInspectId((prev) => (prev === '__you__' ? null : '__you__'));
          return;
        }

        const clickedRoom = nodes.find(
          (n) => Math.hypot(n.x - meterX, n.y - meterY) < 2.2 && n.type === 'room'
        );
        if (clickedRoom) {
          setSelectedInspectId(null);
          setTargetRoomId(clickedRoom.id);
          setTargetPeerId(null);
          setTargetLiveUserId(null);
          focusHighlightRef.current = {
            x: clickedRoom.x,
            y: clickedRoom.y,
            color: '#38BDF8',
            until: Date.now() + 950,
          };
          return;
        }
      }

      setActiveClusterPopover(null);
      setSelectedInspectId(null);

      // Laptop spot placement (or explicit Relocate Spot mode): click anywhere on the floor plan
      if (
        (isSpotPickerActive || (deviceType === 'laptop' && !isSimulating)) &&
        meterX >= WORLD_BOUNDS.minX + 0.45 &&
        meterX <= WORLD_BOUNDS.maxX - 0.45 &&
        meterY >= WORLD_BOUNDS.minY + 0.45 &&
        meterY <= WORLD_BOUNDS.maxY - 0.45
      ) {
        const clampedX = Number(meterX.toFixed(2));
        const clampedY = Number(meterY.toFixed(2));
        setUserPose((prev) => ({
          ...prev,
          x: clampedX,
          y: clampedY,
        }));
        setIsSpotPickerActive(false);
      }
    },
    [
      isSpotPickerActive,
      liveUsers,
      showDemoBots,
      peers,
      nodes,
      deviceType,
      isSimulating,
    ]
  );

  // Mouse pan, zero-rerender hover inspection & click handlers
  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    cancelCameraAnimation();
    const cam = cameraRef.current;
    pointerStateRef.current.isDragging = true;
    pointerStateRef.current.movedPx = 0;
    pointerStateRef.current.startX = e.clientX;
    pointerStateRef.current.startY = e.clientY;
    pointerStateRef.current.origPanX = cam.panX;
    pointerStateRef.current.origPanY = cam.panY;
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const st = pointerStateRef.current;
    const cam = cameraRef.current;
    if (!st.isDragging) {
      const screenX = e.nativeEvent.offsetX;
      const screenY = e.nativeEvent.offsetY;
      const meterX = (screenX - cam.panX) / cam.scale;
      const meterY = (screenY - cam.panY) / cam.scale;

      const hitCluster = renderedClustersRef.current.find(
        (c) => Math.abs(screenX - c.screenX) <= 44 && Math.abs(screenY - c.screenY) <= 22
      );
      if (hitCluster) {
        hoveredMarkerIdRef.current = hitCluster.id;
        setIsCanvasHoverInteractive((prev) => (prev ? prev : true));
        return;
      }

      const hoverLive = liveUsers.find((u) => Math.hypot(u.x - meterX, u.y - meterY) < 1.5);
      if (hoverLive) {
        hoveredMarkerIdRef.current = hoverLive.id;
        setIsCanvasHoverInteractive((prev) => (prev ? prev : true));
        return;
      }

      const hoverPeer = showDemoBots
        ? peers.find((p) => Math.hypot(p.x - meterX, p.y - meterY) < 1.5)
        : undefined;
      if (hoverPeer) {
        hoveredMarkerIdRef.current = hoverPeer.id;
        setIsCanvasHoverInteractive((prev) => (prev ? prev : true));
        return;
      }

      if (Math.hypot(userPoseRef.current.x - meterX, userPoseRef.current.y - meterY) < 1.3) {
        hoveredMarkerIdRef.current = '__you__';
        setIsCanvasHoverInteractive((prev) => (prev ? prev : true));
        return;
      }

      const hoverRoom = nodes.some(
        (n) => Math.hypot(n.x - meterX, n.y - meterY) < 2.0 && n.type === 'room'
      );
      hoveredMarkerIdRef.current = null;
      setIsCanvasHoverInteractive((prev) => (prev === hoverRoom ? prev : hoverRoom));
      return;
    }

    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    st.movedPx = Math.max(st.movedPx, Math.hypot(dx, dy));
    if (!isManualCameraRef.current) return;
    const { width: vw, height: vh } = viewportSizeRef.current;
    applyCamera(
      clampCameraPan(
        {
          scale: cam.scale,
          panX: st.origPanX + dx,
          panY: st.origPanY + dy,
        },
        vw,
        vh
      )
    );
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const st = pointerStateRef.current;
    if (!st.isDragging) return;
    st.isDragging = false;
    if (st.movedPx < 6) {
      selectMapTargetAtClientPoint(e.clientX, e.clientY, {
        x: e.nativeEvent.offsetX,
        y: e.nativeEvent.offsetY,
      });
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const fx = e.nativeEvent.offsetX;
    const fy = e.nativeEvent.offsetY;
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    zoomBy(factor, fx, fy);
  };

  // Touch single-finger pan (when zoomed in) + two-finger pinch zoom handlers
  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    cancelCameraAnimation();
    const st = pointerStateRef.current;
    const cam = cameraRef.current;
    if (e.touches.length === 1) {
      const t = e.touches[0];
      st.isDragging = true;
      st.pinchDist = null;
      st.movedPx = 0;
      st.startX = t.clientX;
      st.startY = t.clientY;
      st.origPanX = cam.panX;
      st.origPanY = cam.panY;
    } else if (e.touches.length === 2) {
      const [t1, t2] = [e.touches[0], e.touches[1]];
      const rect = e.currentTarget.getBoundingClientRect();
      st.isDragging = false;
      st.movedPx = 999;
      st.pinchDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      st.pinchMidX = (t1.clientX + t2.clientX) / 2 - rect.left;
      st.pinchMidY = (t1.clientY + t2.clientY) / 2 - rect.top;
      st.origScale = cam.scale;
      st.origPanX = cam.panX;
      st.origPanY = cam.panY;
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    const st = pointerStateRef.current;
    const { width: vw, height: vh } = viewportSizeRef.current;
    if (e.touches.length === 1 && st.isDragging) {
      const t = e.touches[0];
      const dx = t.clientX - st.startX;
      const dy = t.clientY - st.startY;
      st.movedPx = Math.max(st.movedPx, Math.hypot(dx, dy));
      if (!isManualCameraRef.current) return;
      applyCamera(
        clampCameraPan(
          {
            scale: cameraRef.current.scale,
            panX: st.origPanX + dx,
            panY: st.origPanY + dy,
          },
          vw,
          vh
        )
      );
    } else if (e.touches.length === 2 && st.pinchDist && st.pinchDist > 0) {
      const [t1, t2] = [e.touches[0], e.touches[1]];
      const fit = computeFitCamera(vw, vh);
      const nextDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      const ratio = nextDist / st.pinchDist;
      const nextScale = Math.max(fit.scale, Math.min(72, st.origScale * ratio));
      if (nextScale <= fit.scale * 1.03) {
        isManualCameraRef.current = false;
        applyCamera(fit);
        return;
      }
      isManualCameraRef.current = true;
      const worldX = (st.pinchMidX - st.origPanX) / st.origScale;
      const worldY = (st.pinchMidY - st.origPanY) / st.origScale;
      applyCamera(
        clampCameraPan(
          {
            scale: nextScale,
            panX: st.pinchMidX - worldX * nextScale,
            panY: st.pinchMidY - worldY * nextScale,
          },
          vw,
          vh
        )
      );
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLCanvasElement>) => {
    const st = pointerStateRef.current;
    if (e.touches.length === 0) {
      if (st.isDragging && st.movedPx < 8 && e.changedTouches[0]) {
        selectMapTargetAtClientPoint(e.changedTouches[0].clientX, e.changedTouches[0].clientY);
      }
      st.isDragging = false;
      st.pinchDist = null;
    }
  };

  const firstName = currentUser.name.trim().split(/\s+/)[0] || 'Navigator';
  const totalLiveOnlineCount = (presenceProfile ? 1 : 0) + liveUsers.length;
  const totalDirectoryPeopleCount = liveUsers.length + (showDemoBots ? peers.length : 0);
  const positioningMode: 'Simulation' | 'Hardware BLE' | 'PDR Sensors' = isSimulating
    ? 'Simulation'
    : bleState === 'connected'
      ? 'Hardware BLE'
      : 'PDR Sensors';
  const routeEtaSeconds = Math.max(1, Math.round(remainingDistanceMeters / 1.15));
  const estimatedRouteSteps =
    remainingDistanceMeters <= 0.4 ? 0 : Math.max(1, Math.round(remainingDistanceMeters / 0.72));
  const showBleAutoSuggestion =
    !isSimulating &&
    bleState !== 'connected' &&
    !bleSuggestionDismissed &&
    (bleState === 'unsupported' || bleState === 'denied');

  const handleJoinMapSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = joinNameInput.trim();
    if (!clean) return;
    const profile: SavedPresenceProfile = {
      name: clean,
      color: presenceProfile?.color || pickAvatarColor(`${clean}_${localPresenceTabId}`),
    };
    savePresenceProfile(profile);
    setPresenceProfile(profile);
    setIsJoinPromptOpen(false);
  };

  // Reusable Directory List Content (shared between Desktop Left Sidebar & Mobile Bottom Sheet)
  const renderDirectoryList = (isMobileSheet: boolean) => (
    <>
      <div className="space-y-3">
        <div className="relative">
          <Search
            className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="text"
            value={directorySearch}
            onChange={(e) => setDirectorySearch(e.target.value)}
            placeholder="Search people or rooms..."
            aria-label="Search people or rooms"
            className="w-full min-h-[44px] bg-[#0D121D] border border-white/[0.08] focus:border-sky-400 rounded-xl pl-10 pr-3.5 py-2 text-xs text-white placeholder:text-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          />
        </div>

        <div
          role="tablist"
          aria-label="Directory category"
          className="grid grid-cols-2 p-1 rounded-xl bg-[#0D121D] border border-white/[0.08]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={directoryTab === 'people'}
            onClick={() => setDirectoryTab('people')}
            className={`min-h-[44px] rounded-lg text-xs font-semibold transition-colors ${
              directoryTab === 'people'
                ? 'bg-sky-400 text-slate-950'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            People ({totalDirectoryPeopleCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={directoryTab === 'rooms'}
            onClick={() => setDirectoryTab('rooms')}
            className={`min-h-[44px] rounded-lg text-xs font-semibold transition-colors ${
              directoryTab === 'rooms'
                ? 'bg-sky-400 text-slate-950'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Rooms ({roomDestinations.length})
          </button>
        </div>

        {directoryTab === 'people' && (
          <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-[#0D121D] border border-white/[0.08]">
            <span className="text-xs text-slate-300 font-medium">Demo Bots</span>
            <button
              type="button"
              role="switch"
              aria-checked={showDemoBots}
              onClick={() => setShowDemoBots((prev) => !prev)}
              className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-mono font-semibold border transition-colors ${
                showDemoBots
                  ? 'bg-sky-400/15 text-sky-300 border-sky-400/40'
                  : 'bg-[#141B2B] text-slate-400 border-white/[0.08]'
              }`}
            >
              {showDemoBots ? 'ON' : 'OFF'}
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto pt-3 space-y-2">
        {directoryTab === 'people' ? (
          filteredLiveUsers.length === 0 && filteredPeers.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-8">
              {showDemoBots
                ? 'No matching users found.'
                : 'No other live users connected yet. Toggle Demo Bots ON or open a second tab.'}
            </p>
          ) : (
            <>
              {filteredLiveUsers.map((lu) => {
                const distance =
                  walkableDistancesById.get(lu.id) ??
                  Math.hypot(lu.x - userPose.x, lu.y - userPose.y);
                const isTarget = targetLiveUserId === lu.id;

                return (
                  <button
                    key={lu.id}
                    type="button"
                      onClick={() => {
                      if (isTarget) {
                        setTargetLiveUserId(null);
                      } else {
                        setTargetLiveUserId(lu.id);
                        setTargetPeerId(null);
                        setTargetRoomId(null);
                        focusMapOnPoint(lu.x, lu.y, lu.color);
                      }
                      if (isMobileSheet) setIsMobileSheetOpen(false);
                    }}
                    className={`w-full text-left p-3 rounded-xl border transition-colors flex items-center justify-between gap-3 min-h-[60px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                      isTarget
                        ? 'bg-emerald-500/12 border-emerald-400/50'
                        : 'bg-[#0D121D] border-white/[0.08] hover:border-white/[0.18] hover:bg-[#141B2B]'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <UserAvatar
                        src={lu.avatarUrl}
                        name={lu.name}
                        className="w-9 h-9 rounded-lg text-xs shrink-0"
                        style={{
                          backgroundColor: `${lu.color}25`,
                          color: lu.color,
                          border: `1px solid ${lu.color}55`,
                        }}
                      />
                      <div className="min-w-0">
                        <div className="font-semibold text-white text-sm truncate flex items-center gap-1.5">
                          <span className="truncate">{lu.name}</span>
                          <span className="text-[10px] font-mono uppercase text-emerald-400 shrink-0">
                            Live
                          </span>
                        </div>
                        <div className="text-xs text-slate-400 truncate capitalize">
                          {lu.device} <span aria-hidden="true">·</span> Real-time position
                        </div>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div
                        className={`text-xs font-mono tabular-nums font-semibold ${
                          isTarget ? 'text-emerald-300' : 'text-sky-400'
                        }`}
                      >
                        {distance.toFixed(1)} m
                      </div>
                      <div className="text-[11px] font-medium text-slate-400 mt-0.5">
                        {isTarget ? 'Routing' : 'Route'}
                      </div>
                    </div>
                  </button>
                );
              })}

              {filteredPeers.map((peer) => {
                const distance =
                  walkableDistancesById.get(peer.id) ??
                  Math.hypot(peer.x - userPose.x, peer.y - userPose.y);
                const isTarget = targetPeerId === peer.id;

                return (
                  <button
                    key={peer.id}
                    type="button"
                    onClick={() => {
                      if (isTarget) {
                        setTargetPeerId(null);
                      } else {
                        setTargetPeerId(peer.id);
                        setTargetLiveUserId(null);
                        setTargetRoomId(null);
                        focusMapOnPoint(peer.x, peer.y, '#F59E0B');
                      }
                      if (isMobileSheet) setIsMobileSheetOpen(false);
                    }}
                    className={`w-full text-left p-3 rounded-xl border transition-colors flex items-center justify-between gap-3 min-h-[60px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                      isTarget
                        ? 'bg-amber-500/12 border-amber-400/50'
                        : 'bg-[#0D121D] border-white/[0.06] hover:border-white/[0.16] hover:bg-[#141B2B]'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <UserAvatar
                        src={peer.avatarUrl}
                        name={peer.fullName}
                        className="w-9 h-9 rounded-lg text-xs shrink-0"
                        style={{
                          backgroundColor: `${peer.avatarColor}20`,
                          color: peer.avatarColor,
                          border: `1px solid ${peer.avatarColor}45`,
                        }}
                      />
                      <div className="min-w-0">
                        <div className="font-semibold text-white text-sm truncate flex items-center gap-1.5">
                          <span className="truncate">{peer.fullName}</span>
                          <span className="text-[10px] font-mono uppercase text-slate-500 shrink-0">
                            Demo
                          </span>
                        </div>
                        <div className="text-xs text-slate-400 truncate">
                          {peer.department} <span aria-hidden="true">·</span> {peer.role}
                        </div>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div
                        className={`text-xs font-mono tabular-nums font-semibold ${
                          isTarget ? 'text-amber-300' : 'text-sky-400'
                        }`}
                      >
                        {distance.toFixed(1)} m
                      </div>
                      <div className="text-[11px] font-medium text-slate-400 mt-0.5">
                        {isTarget ? 'Routing' : 'Route'}
                      </div>
                    </div>
                  </button>
                );
              })}
            </>
          )
        ) : filteredRooms.length === 0 ? (
          <p className="text-xs text-slate-500 text-center py-8">No matching rooms found.</p>
        ) : (
          filteredRooms.map((room) => {
            const distance =
              walkableDistancesById.get(room.id) ??
              Math.hypot(room.x - userPose.x, room.y - userPose.y);
            const isTarget = targetRoomId === room.id;

            return (
              <button
                key={room.id}
                type="button"
                onClick={() => {
                  if (isTarget) {
                    setTargetRoomId(null);
                  } else {
                    setTargetRoomId(room.id);
                    setTargetPeerId(null);
                    setTargetLiveUserId(null);
                    focusMapOnPoint(room.x, room.y, '#38BDF8');
                  }
                  if (isMobileSheet) setIsMobileSheetOpen(false);
                }}
                className={`w-full text-left p-3 rounded-xl border transition-colors flex items-center justify-between gap-3 min-h-[60px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                  isTarget
                    ? 'bg-sky-400/12 border-sky-400/50'
                    : 'bg-[#0D121D] border-white/[0.06] hover:border-white/[0.16] hover:bg-[#141B2B]'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-lg bg-[#161F33] border border-white/[0.08] flex items-center justify-center text-sky-400 shrink-0">
                    <MapPin className="w-4 h-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="font-semibold text-white text-sm truncate">{room.label}</div>
                    <div className="text-xs text-slate-400 font-mono tabular-nums">
                      Room {ROOM_CODES[room.id] || ''}
                    </div>
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <div className="text-xs font-mono tabular-nums font-semibold text-sky-400">
                    {distance.toFixed(1)} m
                  </div>
                  <div className="text-[11px] font-medium text-slate-400 mt-0.5">
                    {isTarget ? 'Routing' : 'Route'}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </>
  );

  return (
    <div className="h-[100dvh] w-full bg-[#090A0F] text-slate-100 flex flex-col lg:flex-row font-sans select-none overflow-hidden overflow-x-hidden">
      {/* DESKTOP LEFT WORKSPACE SIDEBAR (lg+) */}
      <aside className="hidden lg:flex lg:w-[340px] lg:shrink-0 flex-col bg-[#111622] border-r border-white/[0.08] p-5 z-20">
        {/* Brand Header */}
        <div className="flex items-center gap-3 pb-4 border-b border-white/[0.08]">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-sky-400 to-blue-500 p-[1.5px] shrink-0">
            <div className="w-full h-full bg-[#111622] rounded-[10px] flex items-center justify-center">
              <Compass className="w-5 h-5 text-sky-400" aria-hidden="true" />
            </div>
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-bold text-white tracking-tight truncate">IndoorNav</h1>
            <p className="text-xs text-slate-400 font-mono tabular-nums">
              Floor 1 <span aria-hidden="true">·</span> {totalLiveOnlineCount} live{' '}
              <span aria-hidden="true">·</span> {displayedDemoBots.length} demo
            </p>
          </div>
        </div>

        {/* Directory Search, Tabs & List */}
        <div className="flex-1 min-h-0 flex flex-col pt-4">{renderDirectoryList(false)}</div>

        {/* User Profile & Sign Out Footer */}
        <div className="pt-4 mt-3 border-t border-white/[0.08] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <UserAvatar
              src={currentUser.avatarUrl}
              name={currentUser.name}
              className="w-8 h-8 rounded-lg bg-sky-400/15 border border-sky-400/30 text-sky-300 text-xs shrink-0"
            />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-white truncate">
                Welcome, {firstName}
              </div>
              <div className="text-[11px] text-slate-400 truncate">{currentUser.role}</div>
            </div>
          </div>

          <button
            type="button"
            onClick={onSignOut}
            className="min-h-[44px] px-3 rounded-xl text-xs font-medium text-slate-300 hover:text-white bg-[#0D121D] hover:bg-slate-800 border border-white/[0.08] transition-colors flex items-center gap-1.5 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
            title="Sign Out"
            aria-label="Sign out"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Sign Out</span>
          </button>
        </div>
      </aside>

      {/* MOBILE COMPACT TOP BAR (< lg) */}
      <header className="lg:hidden min-h-[56px] px-3 py-1.5 bg-[#111622]/95 border-b border-white/[0.08] backdrop-blur-md flex items-center justify-between gap-1.5 shrink-0 z-30">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-sky-400 to-blue-500 p-[1.5px] shrink-0">
            <div className="w-full h-full bg-[#111622] rounded-[6.5px] flex items-center justify-center">
              <Compass className="w-4 h-4 text-sky-400" aria-hidden="true" />
            </div>
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-bold text-white tracking-tight truncate">IndoorNav</h1>
            <p className="text-[11px] text-slate-400 leading-none mt-0.5 truncate font-mono tabular-nums">
              F1 <span aria-hidden="true">·</span>{' '}
              {positioningMode === 'Simulation' ? 'Sim' : `${totalLiveOnlineCount} live`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={toggleLiveSimulation}
            aria-pressed={isSimulating}
            className={`min-h-[44px] px-2.5 rounded-xl text-xs font-semibold border transition-colors flex items-center gap-1.5 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
              isSimulating
                ? 'bg-sky-400 text-slate-950 border-sky-300'
                : 'bg-[#0D121D] text-slate-100 border-white/[0.1] hover:border-white/[0.2]'
            }`}
          >
            {isSimulating ? (
              <Square className="w-3.5 h-3.5 fill-current shrink-0" aria-hidden="true" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current shrink-0" aria-hidden="true" />
            )}
            <span>{isSimulating ? 'Stop Sim' : 'Live Sim'}</span>
          </button>

          <button
            type="button"
            onClick={() => setIsTelemetryOpen((prev) => !prev)}
            aria-expanded={isTelemetryOpen}
            aria-label="Toggle telemetry drawer"
            className={`min-h-[44px] px-2.5 rounded-xl text-xs font-medium border transition-colors flex items-center gap-1.5 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
              isTelemetryOpen
                ? 'bg-white text-slate-950 border-white'
                : 'bg-[#0D121D] text-slate-200 border-white/[0.1]'
            }`}
          >
            <Activity className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">Telemetry</span>
          </button>

          <button
            type="button"
            onClick={onSignOut}
            className="w-11 h-11 rounded-xl text-slate-300 hover:text-white hover:bg-slate-800/80 border border-transparent hover:border-white/[0.08] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
            aria-label="Sign out"
            title="Sign Out"
          >
            <LogOut className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* FULL-BLEED INTERACTIVE SPATIAL MAP VIEWPORT */}
      <main
        ref={mapContainerRef}
        className="flex-1 relative spatial-grid-bg overflow-hidden min-h-0"
      >
        <div className="spatial-vignette pointer-events-none absolute inset-0 z-0" aria-hidden="true" />

        <div className="spatial-stage-perspective w-full h-full relative z-10">
          <div className={`w-full h-full spatial-plate ${is25DMode ? 'spatial-plate--tilt' : ''}`}>
            <canvas
              ref={canvasRef}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={() => {
                pointerStateRef.current.isDragging = false;
                hoveredMarkerIdRef.current = null;
                setIsCanvasHoverInteractive(false);
              }}
              onWheel={handleWheel}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              className={`block w-full h-full touch-none ${
                isCanvasHoverInteractive ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing'
              }`}
            />
          </div>
        </div>

        {/* Mobile Floating Sensor, 2.5D, Labels & Online Pill Controls (Top of Map) */}
        <div className="lg:hidden flex items-start justify-between gap-2 absolute top-3 inset-x-3 z-20 pointer-events-none">
          <div className="flex flex-wrap items-center gap-1.5 pointer-events-auto">
            <button
              type="button"
              onClick={toggleMotionSensors}
              aria-pressed={motionSensorsActive}
              className={`min-h-[44px] px-3 rounded-xl text-xs font-medium border backdrop-blur-md transition-colors flex items-center gap-1.5 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                motionSensorsActive
                  ? 'bg-[#111622]/92 text-emerald-300 border-emerald-500/35'
                  : 'bg-[#111622]/92 text-slate-200 border-white/[0.1]'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{motionSensorsActive ? 'Motion Active' : 'Sensors'}</span>
            </button>

            <button
              type="button"
              onClick={() => setIs25DMode((prev) => !prev)}
              aria-pressed={is25DMode}
              aria-label="Toggle 2.5D perspective"
              className={`min-h-[44px] px-2.5 rounded-xl text-xs font-semibold border backdrop-blur-md transition-colors flex items-center gap-1 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                is25DMode
                  ? 'bg-sky-400 text-slate-950 border-sky-300'
                  : 'bg-[#111622]/92 text-slate-200 border-white/[0.1]'
              }`}
            >
              <Layers className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{is25DMode ? '2.5D' : '2D'}</span>
            </button>

            <button
              type="button"
              onClick={cycleLabelMode}
              aria-label={`Map label visibility: ${labelMode}. Tap to cycle.`}
              className={`min-h-[44px] px-2.5 rounded-xl text-xs font-medium border backdrop-blur-md transition-colors flex items-center gap-1 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                labelMode === 'all'
                  ? 'bg-sky-400/20 text-sky-200 border-sky-400/45'
                  : labelMode === 'minimal'
                    ? 'bg-[#111622]/92 text-slate-400 border-white/[0.1]'
                    : 'bg-[#111622]/92 text-slate-200 border-white/[0.1]'
              }`}
            >
              <Tag className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
              <span className="capitalize">
                {labelMode === 'minimal' ? 'Min' : labelMode}
              </span>
            </button>

            {motionSensorsActive && (
              <button
                type="button"
                onClick={alignPhoneHeadingToMap}
                className="min-h-[44px] px-3 rounded-xl text-xs font-medium bg-[#111622]/92 text-sky-300 border border-white/[0.1] backdrop-blur-md transition-colors flex items-center gap-1.5 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                aria-label="Align compass heading to map north"
              >
                <Compass className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Align</span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setIsOnlineDropdownOpen((prev) => !prev)}
            aria-expanded={isOnlineDropdownOpen}
            className="pointer-events-auto min-h-[44px] px-3 rounded-xl text-xs font-semibold bg-[#111622]/94 hover:bg-[#171E2E] text-white border border-white/[0.12] backdrop-blur-md flex items-center gap-2 whitespace-nowrap shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <span
              className={`w-2 h-2 rounded-full ${
                presenceStatus === 'connected' ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
              aria-hidden="true"
            />
            <span className="font-mono tabular-nums">{totalLiveOnlineCount} Online</span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
          </button>
        </div>

        {/* Desktop Floating Top Control Bar (Non-overlapping Left + Right groups) */}
        <div className="hidden lg:flex items-center justify-between gap-3 absolute top-3.5 inset-x-3.5 z-20 pointer-events-none">
          <div className="flex items-center gap-2 pointer-events-auto">
            <button
              type="button"
              onClick={toggleLiveSimulation}
              aria-pressed={isSimulating}
              className={`min-h-[44px] flex items-center gap-2 px-3.5 rounded-xl text-xs font-semibold border backdrop-blur-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                isSimulating
                  ? 'bg-sky-400 text-slate-950 border-sky-300 shadow-lg shadow-sky-500/15'
                  : 'bg-[#111622]/92 hover:bg-[#171E2E] text-white border-white/[0.12]'
              }`}
              title="Simulate live walking trajectory, noisy BLE beacons, Kalman filtering & A* navigation"
            >
              {isSimulating ? (
                <Square className="w-3.5 h-3.5 fill-current shrink-0" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current shrink-0" aria-hidden="true" />
              )}
              <span>{isSimulating ? 'Stop Live Simulation' : 'Live Simulation Mode'}</span>
            </button>

            <button
              type="button"
              onClick={toggleMotionSensors}
              aria-pressed={motionSensorsActive}
              className={`min-h-[44px] flex items-center gap-2 px-3.5 rounded-xl text-xs font-medium border backdrop-blur-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                motionSensorsActive
                  ? 'bg-[#111622]/90 text-emerald-300 border-emerald-500/35'
                  : 'bg-[#111622]/90 hover:bg-[#171E2E] text-slate-200 border-white/[0.1]'
              }`}
              title="Toggle anti-shake walking step detection & compass heading (locks active path while enabled)"
            >
              <Smartphone className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{sensorStatusMessage}</span>
            </button>

            {motionSensorsActive && (
              <button
                type="button"
                onClick={alignPhoneHeadingToMap}
                className="min-h-[44px] flex items-center gap-1.5 px-3.5 rounded-xl text-xs font-medium bg-[#111622]/90 hover:bg-[#171E2E] text-sky-300 border border-white/[0.1] backdrop-blur-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                title="Point your phone toward the top of the map and tap Align"
              >
                <Compass className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Align North</span>
              </button>
            )}

            {bleState !== 'unsupported' && bleState !== 'checking' && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setIsBleModalOpen(true)}
                  className={`min-h-[44px] flex items-center gap-1.5 px-3.5 rounded-xl text-xs font-medium border backdrop-blur-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                    bleState === 'connected'
                      ? 'bg-[#111622]/90 text-emerald-300 border-emerald-500/35'
                      : 'bg-[#111622]/90 hover:bg-[#171E2E] text-slate-200 border-white/[0.1]'
                  }`}
                  title="Pair or filter physical BLE beacon devices via Web Bluetooth"
                >
                  <Bluetooth className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                  <span className="max-w-[130px] truncate">
                    {bleState === 'connected' && bleDeviceName ? bleDeviceName : 'Pair BLE'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={refreshHardwareBle}
                  disabled={bleBusy}
                  aria-label="Refresh Bluetooth devices and signal"
                  title="Refresh Bluetooth devices & signal"
                  className="w-11 h-11 rounded-xl bg-[#111622]/90 hover:bg-[#171E2E] disabled:opacity-60 text-slate-200 border border-white/[0.1] backdrop-blur-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 text-sky-400 ${bleBusy ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 pointer-events-auto">
            {/* Compact Smart Label Visibility Toggle (Auto / All / Minimal) */}
            <button
              type="button"
              onClick={cycleLabelMode}
              title="Cycle map labels: Auto (smart initials) → All → Minimal"
              aria-label={`Labels mode: ${labelMode}. Click to switch.`}
              className={`min-h-[44px] flex items-center gap-1.5 px-3 rounded-xl text-xs font-semibold border backdrop-blur-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                labelMode === 'all'
                  ? 'bg-sky-400/18 text-sky-200 border-sky-400/45'
                  : labelMode === 'minimal'
                    ? 'bg-[#111622]/92 hover:bg-[#171E2E] text-slate-400 border-white/[0.1]'
                    : 'bg-[#111622]/92 hover:bg-[#171E2E] text-slate-100 border-white/[0.12]'
              }`}
            >
              <Tag className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
              <span>
                Labels:{' '}
                <span className="text-sky-300 capitalize">
                  {labelMode === 'auto' ? 'Auto' : labelMode === 'all' ? 'All' : 'Minimal'}
                </span>
              </span>
            </button>

            {/* Sleek 2D Plan / 2.5D Tilt Segmented Control */}
            <div
              role="group"
              aria-label="Floor plan perspective"
              className="flex items-center p-1 rounded-xl bg-[#111622]/92 border border-white/[0.12] backdrop-blur-md"
            >
              <button
                type="button"
                onClick={() => setIs25DMode(false)}
                aria-pressed={!is25DMode}
                className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                  !is25DMode
                    ? 'bg-sky-400 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                2D Plan
              </button>
              <button
                type="button"
                onClick={() => setIs25DMode(true)}
                aria-pressed={is25DMode}
                className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1 whitespace-nowrap ${
                  is25DMode
                    ? 'bg-sky-400 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <Layers className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>2.5D Tilt</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => setIsOnlineDropdownOpen((prev) => !prev)}
              aria-expanded={isOnlineDropdownOpen}
              className={`min-h-[44px] flex items-center gap-2 px-3.5 rounded-xl text-xs font-semibold border backdrop-blur-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                isOnlineDropdownOpen
                  ? 'bg-emerald-500/15 text-emerald-200 border-emerald-400/50'
                  : 'bg-[#111622]/92 hover:bg-[#171E2E] text-white border-white/[0.12]'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  presenceStatus === 'connected' ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
                aria-hidden="true"
              />
              <span className="font-mono tabular-nums">{totalLiveOnlineCount} Online</span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => setIsTelemetryOpen((prev) => !prev)}
              aria-expanded={isTelemetryOpen}
              className={`min-h-[44px] flex items-center gap-2 px-3.5 rounded-xl text-xs font-medium border backdrop-blur-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                isTelemetryOpen
                  ? 'bg-white text-slate-950 border-white'
                  : 'bg-[#111622]/92 hover:bg-[#171E2E] text-slate-100 border-white/[0.1]'
              }`}
            >
              <Activity className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Telemetry</span>
              <span
                className={`font-mono text-[11px] ${
                  isTelemetryOpen ? 'text-slate-600' : 'text-sky-400'
                }`}
              >
                {positioningMode}
              </span>
            </button>
          </div>
        </div>

        {/* Clickable Online Users Dropdown Overlay (Mobile & Desktop) */}
        {isOnlineDropdownOpen && (
          <>
            <div
              onClick={() => setIsOnlineDropdownOpen(false)}
              className="fixed inset-0 z-30"
              aria-hidden="true"
            />
            <div
              role="dialog"
              aria-label="Online Floor Users"
              className="absolute top-[64px] right-3 lg:right-3.5 z-40 w-[min(328px,calc(100vw-24px))] max-h-[70dvh] bg-[#111622]/98 backdrop-blur-xl border border-white/[0.12] rounded-2xl shadow-2xl flex flex-col overflow-hidden"
            >
              <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-bold text-white flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        presenceStatus === 'connected' ? 'bg-emerald-400' : 'bg-amber-400'
                      }`}
                      aria-hidden="true"
                    />
                    <span>Online Users ({totalLiveOnlineCount})</span>
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                    channel: live-indoor-users · {presenceStatus}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsOnlineDropdownOpen(false)}
                  aria-label="Close online users menu"
                  className="w-9 h-9 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-3 space-y-2">
                {/* Local User Row */}
                <div className="p-2.5 rounded-xl bg-[#0D121D] border border-sky-400/25 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <UserAvatar
                      src={currentUser.avatarUrl}
                      name={presenceProfile?.name || firstName}
                      className="w-8 h-8 rounded-lg text-xs text-white shrink-0 border border-white/20"
                      style={{
                        backgroundColor: presenceProfile?.color || '#3B82F6',
                      }}
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white truncate">
                        You · {presenceProfile?.name || 'Guest'}
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono tabular-nums flex items-center gap-1">
                        {deviceType === 'laptop' ? (
                          <Laptop className="w-3 h-3" aria-hidden="true" />
                        ) : (
                          <Smartphone className="w-3 h-3" aria-hidden="true" />
                        )}
                        <span>
                          ({userPose.x.toFixed(1)}, {userPose.y.toFixed(1)})
                        </span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setIsOnlineDropdownOpen(false);
                      setIsJoinPromptOpen(true);
                    }}
                    className="min-h-[36px] px-2.5 rounded-lg text-[11px] font-medium bg-[#141B2B] hover:bg-slate-800 text-slate-200 border border-white/[0.08] flex items-center gap-1 shrink-0"
                  >
                    <Edit3 className="w-3 h-3" aria-hidden="true" />
                    <span>Name</span>
                  </button>
                </div>

                {/* Remote Connected Live Users */}
                {liveUsers.length === 0 ? (
                  <p className="text-[11px] text-slate-400 text-center py-4 px-2">
                    No other devices connected yet. Open this app in another tab or mobile browser to see live markers appear.
                  </p>
                ) : (
                  liveUsers.map((lu) => {
                    const dist =
                      walkableDistancesById.get(lu.id) ??
                      Math.hypot(lu.x - userPose.x, lu.y - userPose.y);
                    const isRouting = targetLiveUserId === lu.id;
                    return (
                      <button
                        key={lu.id}
                        type="button"
                        onClick={() => {
                          if (isRouting) {
                            setTargetLiveUserId(null);
                          } else {
                            setTargetLiveUserId(lu.id);
                            setTargetPeerId(null);
                            setTargetRoomId(null);
                            focusMapOnPoint(lu.x, lu.y, lu.color);
                          }
                          setIsOnlineDropdownOpen(false);
                        }}
                        className={`w-full min-h-[48px] p-2.5 rounded-xl border text-left flex items-center justify-between gap-2 transition-colors ${
                          isRouting
                            ? 'bg-emerald-500/15 border-emerald-400/50'
                            : 'bg-[#0D121D] border-white/[0.08] hover:border-white/[0.2]'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <UserAvatar
                            src={lu.avatarUrl}
                            name={lu.name}
                            className="w-8 h-8 rounded-lg text-xs text-slate-950 shrink-0 border border-white/15"
                            style={{ backgroundColor: lu.color }}
                          />
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-white truncate">{lu.name}</div>
                            <div className="text-[11px] text-slate-400 capitalize">
                              {lu.device} · ({lu.x.toFixed(1)}, {lu.y.toFixed(1)})
                            </div>
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-xs font-mono tabular-nums font-semibold text-sky-400">
                            {dist.toFixed(1)} m
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {isRouting ? 'Routing' : 'Navigate'}
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="p-3 border-t border-white/[0.08] bg-[#0D121D]/80 space-y-2">
                {deviceType === 'laptop' && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsSpotPickerActive((prev) => !prev);
                      setIsOnlineDropdownOpen(false);
                    }}
                    className={`w-full min-h-[44px] px-3 rounded-xl text-xs font-medium border transition-colors flex items-center justify-between ${
                      isSpotPickerActive
                        ? 'bg-sky-400 text-slate-950 border-sky-300'
                        : 'bg-[#141B2B] hover:bg-[#1B2438] text-slate-200 border-white/[0.08]'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Set My Spot on Map</span>
                    </span>
                    <span className="text-[11px] font-mono">
                      {isSpotPickerActive ? 'Click map' : 'Laptop'}
                    </span>
                  </button>
                )}

                <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-[#141B2B] border border-white/[0.08]">
                  <span className="text-xs font-medium text-slate-200">Demo Bots</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={showDemoBots}
                    onClick={() => setShowDemoBots((prev) => !prev)}
                    className={`min-h-[34px] px-3 rounded-lg text-xs font-mono font-semibold border transition-colors ${
                      showDemoBots
                        ? 'bg-sky-400/20 text-sky-300 border-sky-400/40'
                        : 'bg-[#0D121D] text-slate-400 border-white/[0.08]'
                    }`}
                  >
                    {showDemoBots ? 'ON' : 'OFF'}
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* Non-Intrusive 1-Step "Join Floor Map" Prompt */}
        {isJoinPromptOpen && (
          <div className="absolute top-[68px] left-1/2 -translate-x-1/2 z-40 w-[min(380px,calc(100%-24px))]">
            <form
              onSubmit={handleJoinMapSubmit}
              className="bg-[#111622]/96 backdrop-blur-xl border border-sky-400/35 rounded-2xl p-4 shadow-2xl space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <UserAvatar
                    src={currentUser.avatarUrl}
                    name={joinNameInput || currentUser.name}
                    className="w-9 h-9 rounded-xl bg-sky-400/15 border border-sky-400/35 text-sky-300 text-xs shrink-0"
                  />
                  <div className="min-w-0">
                    <h2 className="text-sm font-bold text-white">Join Floor Map</h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      {deviceType === 'mobile'
                        ? 'Share your live indoor position with others on Floor 1.'
                        : 'Appear on the map now. Click any corridor spot to set your position.'}
                    </p>
                  </div>
                </div>
                {presenceProfile && (
                  <button
                    type="button"
                    onClick={() => setIsJoinPromptOpen(false)}
                    aria-label="Close join prompt"
                    className="w-9 h-9 rounded-lg text-slate-400 hover:text-white flex items-center justify-center"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={joinNameInput}
                  onChange={(e) => setJoinNameInput(e.target.value)}
                  placeholder="Enter your display name..."
                  aria-label="Your display name for the floor map"
                  maxLength={32}
                  autoFocus
                  className="flex-1 min-w-0 min-h-[44px] bg-[#0D121D] border border-white/[0.12] focus:border-sky-400 rounded-xl px-3 py-2 text-sm text-white placeholder:text-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                />
                <button
                  type="submit"
                  disabled={!joinNameInput.trim()}
                  className="min-h-[44px] px-4 rounded-xl bg-sky-400 hover:bg-sky-300 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 text-xs font-bold whitespace-nowrap transition-colors"
                >
                  Join Map
                </button>
              </div>
            </form>
          </div>
        )}

        {/* Glass Popover Card for Clustered Users */}
        {activeClusterPopover && (
          <div
            role="dialog"
            aria-label={`Cluster of ${activeClusterPopover.members.length} users`}
            style={{
              left: `${Math.max(12, Math.min(viewportSize.width - 312, activeClusterPopover.screenX - 150))}px`,
              top: `${Math.max(66, Math.min(viewportSize.height - 280, activeClusterPopover.screenY + 20))}px`,
            }}
            className="absolute z-40 w-[300px] max-w-[calc(100vw-24px)] max-h-[260px] bg-[#111622]/96 backdrop-blur-xl border border-white/[0.14] rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-fade-in"
          >
            <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Users className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                <span className="text-xs font-bold text-white truncate">
                  {activeClusterPopover.members.length} Users Nearby
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveClusterPopover(null)}
                aria-label="Close cluster list"
                className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center shrink-0"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
              {activeClusterPopover.members.map((member) => {
                const dist =
                  walkableDistancesById.get(member.id) ??
                  Math.hypot(member.x - userPose.x, member.y - userPose.y);
                return (
                  <div
                    key={member.id}
                    className="p-2 rounded-xl bg-[#0D121D] border border-white/[0.07] flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <UserAvatar
                        src={member.avatarUrl}
                        name={member.name}
                        className="w-8 h-8 rounded-lg text-xs shrink-0 border border-white/15"
                        style={{
                          backgroundColor: `${member.color}25`,
                          color: member.color,
                        }}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate flex items-center gap-1.5">
                          <span className="truncate">{member.name}</span>
                          {member.isLive && (
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
                          )}
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono tabular-nums truncate">
                          {dist.toFixed(1)} m · {member.isLive ? 'Live' : 'Demo'}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedInspectId(member.id);
                          setActiveClusterPopover(null);
                          focusMapOnPoint(member.x, member.y, member.color, 48);
                        }}
                        className="min-h-[32px] px-2 rounded-lg text-[11px] font-medium bg-[#141B2B] hover:bg-slate-800 text-slate-200 border border-white/[0.08] transition-colors"
                      >
                        Focus
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (member.kind === 'live') {
                            setTargetLiveUserId(member.id);
                            setTargetPeerId(null);
                          } else {
                            setTargetPeerId(member.id);
                            setTargetLiveUserId(null);
                          }
                          setTargetRoomId(null);
                          setSelectedInspectId(member.id);
                          setActiveClusterPopover(null);
                          focusMapOnPoint(member.x, member.y, member.color, 46);
                        }}
                        className="min-h-[32px] px-2 rounded-lg text-[11px] font-semibold bg-sky-400 hover:bg-sky-300 text-slate-950 transition-colors"
                      >
                        Navigate
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Laptop Spot-Picker Active Hint */}
        {isSpotPickerActive && (
          <div className="absolute top-[68px] left-1/2 -translate-x-1/2 z-30 px-3.5 py-2 rounded-xl bg-sky-400 text-slate-950 text-xs font-semibold shadow-xl flex items-center gap-2">
            <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Click anywhere on the floor plan to place your marker</span>
          </div>
        )}

        {/* Desktop Floating Wayfinding Guidance Card (Anchored cleanly below Top-Left controls) */}
        {activeTarget && (
          <div className="hidden lg:block absolute top-[68px] left-3.5 w-[348px] z-20 animate-fade-in">
            <div
              className={`border rounded-2xl px-4 py-3 shadow-2xl backdrop-blur-xl flex items-center justify-between gap-3 transition-colors ${
                hasArrived
                  ? 'bg-emerald-950/92 border-emerald-500/50'
                  : 'bg-[#111622]/92 border-white/[0.1]'
              }`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                    hasArrived
                      ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/35'
                      : 'bg-sky-400/12 text-sky-400 border-sky-400/30'
                  }`}
                >
                  {hasArrived ? (
                    <CheckCircle2 className="w-5 h-5" aria-hidden="true" />
                  ) : (
                    <Navigation className="w-4 h-4" aria-hidden="true" />
                  )}
                </div>

                <div className="min-w-0">
                  <div className="text-xs text-slate-400 truncate">
                    {hasArrived ? 'Arrived at' : 'Routing to'}{' '}
                    <span
                      className={`font-semibold ${
                        hasArrived ? 'text-emerald-300' : 'text-sky-300'
                      }`}
                    >
                      {activeTarget.name}
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-white truncate mt-0.5">
                    {hasArrived ? 'Destination reached' : activeTarget.subtext}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] text-slate-400 mt-0.5 font-mono tabular-nums">
                    <Clock className="w-3 h-3 text-slate-500 shrink-0" aria-hidden="true" />
                    <span>
                      {hasArrived
                        ? 'At target location'
                        : `~${routeEtaSeconds}s walk · ~${estimatedRouteSteps} steps`}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                {!hasArrived && (
                  <div className="text-right">
                    <div className="text-sm font-bold font-mono tabular-nums text-white leading-none">
                      {remainingDistanceMeters.toFixed(1)} m
                    </div>
                    <div className="text-[10px] text-slate-400 mt-1">A* dist</div>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setTargetPeerId(null);
                    setTargetLiveUserId(null);
                    setTargetRoomId(null);
                  }}
                  className="min-h-[44px] px-3 rounded-xl text-xs font-semibold bg-[#1A2233] hover:bg-slate-800 text-slate-200 border border-white/[0.08] transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  {hasArrived ? 'Done' : 'Cancel'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Auto-Suggested Evaluator Banner when Web Bluetooth is Unavailable or Denied */}
        {showBleAutoSuggestion && (
          <div className="absolute bottom-3.5 left-3.5 right-[68px] lg:right-auto lg:left-1/2 lg:-translate-x-1/2 lg:w-[480px] z-20">
            <div className="bg-[#111622]/94 backdrop-blur-xl border border-white/[0.12] rounded-2xl px-3.5 py-2.5 shadow-2xl flex items-center justify-between gap-2.5">
              <div className="min-w-0 flex items-center gap-2.5">
                <Bluetooth className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
                <p className="text-xs text-slate-200 leading-snug">
                  {bleState === 'denied'
                    ? 'Bluetooth access declined. Run Live Simulation Mode to preview Kalman BLE + PDR.'
                    : 'Web Bluetooth unavailable. Start Live Simulation Mode to preview Kalman BLE + A*.'}
                </p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={toggleLiveSimulation}
                  className="min-h-[44px] px-3 rounded-xl bg-sky-400 hover:bg-sky-300 text-slate-950 text-xs font-semibold whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300"
                >
                  Start Sim
                </button>
                <button
                  type="button"
                  onClick={() => setBleSuggestionDismissed(true)}
                  aria-label="Dismiss Bluetooth suggestion"
                  className="w-11 h-11 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800/80 flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Map Camera Controls (Bottom-Right on both Phone & Desktop — strict 44x44 tap targets) */}
        <div className="absolute bottom-3.5 right-3.5 z-20 flex flex-col gap-1.5">
          <button
            type="button"
            onClick={() => zoomBy(1.25)}
            aria-label="Zoom in"
            title="Zoom in"
            className="w-11 h-11 rounded-xl bg-[#111622]/90 hover:bg-[#171E2E] border border-white/[0.1] backdrop-blur-md text-slate-200 flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => zoomBy(0.8)}
            aria-label="Zoom out"
            title="Zoom out"
            className="w-11 h-11 rounded-xl bg-[#111622]/90 hover:bg-[#171E2E] border border-white/[0.1] backdrop-blur-md text-slate-200 flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <Minus className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={centerOnUser}
            aria-label="Center on my location"
            title="Center on my location"
            className="w-11 h-11 rounded-xl bg-[#111622]/90 hover:bg-[#171E2E] border border-white/[0.1] backdrop-blur-md text-sky-400 flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <LocateFixed className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={fitFloorPlan}
            aria-label="Fit entire floor plan"
            title="Fit floor plan"
            className="w-11 h-11 rounded-xl bg-[#111622]/90 hover:bg-[#171E2E] border border-white/[0.1] backdrop-blur-md text-slate-300 flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <Maximize2 className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Desktop Subtle Telemetry Strip (Hidden when auto-suggestion banner is visible) */}
        {!showBleAutoSuggestion && (
          <div className="hidden lg:flex items-center gap-2.5 absolute bottom-3.5 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-xl bg-[#111622]/85 border border-white/[0.08] backdrop-blur-md text-[11px] text-slate-400 pointer-events-none z-20">
            <span className="font-mono tabular-nums text-slate-200">
              HDG {String(userPose.heading).padStart(3, '0')}°
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{userPose.stepCount} steps</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {isSimulating
                ? `Kalman ±${kalmanError.toFixed(1)}m`
                : `${totalLiveOnlineCount} live · ${displayedDemoBots.length} demo`}
            </span>
          </div>
        )}
      </main>

      {/* COLLAPSIBLE MINIMALIST TELEMETRY DRAWER / HUD */}
      {isTelemetryOpen && (
        <>
          <div
            onClick={() => setIsTelemetryOpen(false)}
            className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[1px] lg:bg-transparent lg:backdrop-blur-none"
            aria-hidden="true"
          />
          <aside
            role="dialog"
            aria-modal="false"
            aria-label="Live Positioning Telemetry"
            className="fixed inset-y-0 right-0 z-50 w-full max-w-[348px] h-[100dvh] bg-[#111622]/98 backdrop-blur-xl border-l border-white/[0.08] shadow-2xl flex flex-col"
          >
            <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
              <div>
                <h2 className="text-sm font-bold text-white tracking-tight">Live Telemetry</h2>
                <p className="text-[11px] text-slate-400 mt-0.5 font-mono">
                  Kalman BLE <span aria-hidden="true">·</span> PDR <span aria-hidden="true">·</span> A*
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsTelemetryOpen(false)}
                aria-label="Close telemetry drawer"
                className="w-11 h-11 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800/80 border border-white/[0.08] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
              {/* Positioning Mode Card */}
              <div className="p-3.5 rounded-xl bg-[#0D121D] border border-white/[0.08] space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-400">Positioning Mode</span>
                  <span
                    className={`font-mono font-semibold ${
                      positioningMode === 'Simulation'
                        ? 'text-sky-400'
                        : positioningMode === 'Hardware BLE'
                          ? 'text-emerald-400'
                          : 'text-slate-200'
                    }`}
                  >
                    {positioningMode}
                  </span>
                </div>
                {bleDeviceName && (
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>BLE Device</span>
                    <span className="font-mono text-slate-200 truncate max-w-[160px]">
                      {bleDeviceName}
                    </span>
                  </div>
                )}
                <div className="flex items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={toggleLiveSimulation}
                    className={`flex-1 min-h-[44px] px-3 rounded-xl text-xs font-semibold border transition-colors flex items-center justify-center gap-1.5 ${
                      isSimulating
                        ? 'bg-sky-400 text-slate-950 border-sky-300'
                        : 'bg-[#141B2B] hover:bg-[#1B2438] text-white border-white/[0.1]'
                    }`}
                  >
                    {isSimulating ? (
                      <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                    )}
                    <span>{isSimulating ? 'Stop Simulation' : 'Run Simulation'}</span>
                  </button>

                  {bleState !== 'unsupported' && bleState !== 'checking' ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setIsBleModalOpen(true)}
                        className="min-h-[44px] px-3 rounded-xl text-xs font-medium bg-[#141B2B] hover:bg-[#1B2438] text-slate-200 border border-white/[0.1] flex items-center gap-1.5"
                      >
                        <Bluetooth className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                        <span>{bleState === 'connected' ? 'BLE' : 'Pair BLE'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={refreshHardwareBle}
                        disabled={bleBusy}
                        aria-label="Refresh Bluetooth devices"
                        title="Refresh Bluetooth devices & signal"
                        className="w-11 h-11 rounded-xl bg-[#141B2B] hover:bg-[#1B2438] disabled:opacity-60 text-slate-200 border border-white/[0.1] flex items-center justify-center shrink-0"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 text-sky-400 ${bleBusy ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {/* PDR Metrics */}
              <div className="p-3.5 rounded-xl bg-[#0D121D] border border-white/[0.08]">
                <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-2.5">
                  PDR Inertial Fusion
                </div>
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="p-2 rounded-lg bg-[#111622] border border-white/[0.06]">
                    <div className="text-[10px] text-slate-400">Steps</div>
                    <div className="text-sm font-mono tabular-nums font-bold text-white mt-0.5">
                      {userPose.stepCount}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-[#111622] border border-white/[0.06]">
                    <div className="text-[10px] text-slate-400">Heading</div>
                    <div className="text-sm font-mono tabular-nums font-bold text-sky-400 mt-0.5">
                      {String(userPose.heading).padStart(3, '0')}°
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-[#111622] border border-white/[0.06]">
                    <div className="text-[10px] text-slate-400">Walked</div>
                    <div className="text-sm font-mono tabular-nums font-bold text-white mt-0.5">
                      {userPose.totalDistanceMeters.toFixed(1)}m
                    </div>
                  </div>
                </div>
              </div>

              {/* Active A* Route Metrics */}
              <div className="p-3.5 rounded-xl bg-[#0D121D] border border-white/[0.08] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                    A* Floor Route
                  </span>
                  <span className="text-xs font-mono tabular-nums text-sky-400">
                    {activeTarget
                      ? hasArrived
                        ? 'Arrived'
                        : `${remainingDistanceMeters.toFixed(1)}m · ~${routeEtaSeconds}s · ~${estimatedRouteSteps} steps`
                      : 'Idle'}
                  </span>
                </div>
                <div className="text-xs text-white font-medium truncate">
                  {activeTarget ? activeTarget.name : 'Select a peer or room to route'}
                </div>
              </div>

              {/* BLE Raw RSSI vs 1D Kalman Distance */}
              <div className="p-3.5 rounded-xl bg-[#0D121D] border border-white/[0.08] space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                    Raw RSSI vs. Kalman
                  </span>
                  {isSimulating && (
                    <span className="text-[11px] font-mono tabular-nums text-slate-300">
                      <span className="text-amber-400">±{rawJitterError.toFixed(1)}m</span>
                      <span className="text-slate-500"> → </span>
                      <span className="text-cyan-400">±{kalmanError.toFixed(1)}m</span>
                    </span>
                  )}
                </div>

                <div className="space-y-1.5">
                  {beacons.map((b) => (
                    <div
                      key={b.id}
                      className="px-2.5 py-2 rounded-lg bg-[#111622] border border-white/[0.06] flex items-center justify-between text-xs font-mono tabular-nums"
                    >
                      <div className="min-w-0">
                        <span className="font-semibold text-slate-200">{b.id}</span>
                        <span className="text-slate-500 font-sans text-[11px] ml-1.5">
                          {b.name}
                        </span>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-[11px]">
                          <span className="text-amber-400">{b.currentRawRssi.toFixed(0)}dBm</span>
                          <span className="text-slate-500"> → </span>
                          <span className="text-cyan-400">{b.filteredRssi.toFixed(0)}dBm</span>
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {b.rawDistance.toFixed(1)}m → {b.estimatedDistance.toFixed(1)}m
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Realtime Peers Status */}
              <div className="p-3.5 rounded-xl bg-[#0D121D] border border-white/[0.08] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold flex items-center gap-1.5">
                    <Radio className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                    <span>Realtime Presence</span>
                  </span>
                  <span className="text-xs font-mono tabular-nums font-semibold text-emerald-400">
                    {totalLiveOnlineCount} live
                  </span>
                </div>
                <div className="space-y-1">
                  {liveUsers.map((lu) => (
                    <div
                      key={lu.id}
                      className="flex items-center justify-between text-[11px] py-1 border-b border-white/[0.04] last:border-b-0"
                    >
                      <span className="text-emerald-300 truncate">{lu.name}</span>
                      <span className="font-mono tabular-nums text-slate-400 shrink-0">
                        ({lu.x.toFixed(1)}, {lu.y.toFixed(1)})
                      </span>
                    </div>
                  ))}
                  {displayedDemoBots.map((peer) => (
                    <div
                      key={peer.id}
                      className="flex items-center justify-between text-[11px] py-1 border-b border-white/[0.04] last:border-b-0"
                    >
                      <span className="text-slate-300 truncate">{peer.fullName}</span>
                      <span className="font-mono tabular-nums text-slate-400 shrink-0">
                        ({peer.x.toFixed(1)}, {peer.y.toFixed(1)})
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </aside>
        </>
      )}

      {/* MOBILE THUMB-ZONE BOTTOM WAYFINDING DOCK (< lg) */}
      <div className="lg:hidden shrink-0 bg-[#111622] border-t border-white/[0.08] px-3 py-2 z-30">
        {activeTarget ? (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setIsMobileSheetOpen(true)}
              className="min-h-[44px] flex items-center gap-2.5 min-w-0 flex-1 text-left py-1 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
            >
              <div
                className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                  hasArrived
                    ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/35'
                    : 'bg-sky-400/12 text-sky-400 border-sky-400/30'
                }`}
              >
                {hasArrived ? (
                  <CheckCircle2 className="w-5 h-5" aria-hidden="true" />
                ) : (
                  <Navigation className="w-4 h-4" aria-hidden="true" />
                )}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-sm font-bold text-white truncate">{activeTarget.name}</span>
                  <ChevronUp className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-400 truncate">
                  {hasArrived ? (
                    <span className="text-emerald-400 font-sans font-medium">
                      Arrived at destination
                    </span>
                  ) : (
                    <>
                      <span className="text-sky-400 font-semibold">
                        {remainingDistanceMeters.toFixed(1)} m
                      </span>{' '}
                      · ~{routeEtaSeconds}s · ~{estimatedRouteSteps} steps
                    </>
                  )}
                </div>
              </div>
            </button>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setIsMobileSheetOpen(true)}
                aria-label="Open directory"
                className="min-h-[44px] px-3 rounded-xl text-xs font-semibold bg-[#182030] text-slate-200 border border-white/[0.08] flex items-center gap-1.5"
              >
                <Users className="w-3.5 h-3.5" aria-hidden="true" />
                <span>List</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setTargetPeerId(null);
                  setTargetLiveUserId(null);
                  setTargetRoomId(null);
                }}
                className="min-h-[44px] px-3 rounded-xl text-xs font-semibold bg-slate-800 text-slate-200 border border-white/[0.08]"
              >
                {hasArrived ? 'Done' : 'Cancel'}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setIsMobileSheetOpen(true)}
            className="w-full min-h-[46px] px-4 rounded-xl bg-sky-400 hover:bg-sky-300 text-slate-950 text-sm font-semibold flex items-center justify-between transition-colors"
          >
            <span className="flex items-center gap-2">
              <Users className="w-4 h-4" aria-hidden="true" />
              <span>Find People &amp; Rooms</span>
            </span>
            <span className="text-xs font-mono tabular-nums font-bold">
              {totalLiveOnlineCount} live
            </span>
          </button>
        )}
      </div>

      {/* MOBILE BOTTOM SHEET DIRECTORY (< lg) */}
      {isMobileSheetOpen && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsMobileSheetOpen(false);
          }}
          className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end bg-black/65 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Floor 1 Directory"
        >
          <div className="w-full max-h-[78dvh] bg-[#111622] border-t border-white/[0.1] rounded-t-2xl px-4 pt-2.5 pb-6 flex flex-col shadow-2xl animate-sheet-up">
            {/* Grab Handle */}
            <div
              className="w-10 h-1 rounded-full bg-slate-700 mx-auto mb-3 shrink-0"
              aria-hidden="true"
            />

            <div className="flex items-center justify-between pb-3 border-b border-white/[0.08]">
              <div>
                <h2 className="text-base font-bold text-white leading-tight">Floor 1 Directory</h2>
                <p className="text-xs text-slate-400 mt-0.5 font-mono tabular-nums">
                  {totalLiveOnlineCount} live <span aria-hidden="true">·</span>{' '}
                  {displayedDemoBots.length} demo <span aria-hidden="true">·</span>{' '}
                  {roomDestinations.length} rooms
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsMobileSheetOpen(false)}
                aria-label="Close directory"
                className="w-11 h-11 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 flex flex-col pt-3">{renderDirectoryList(true)}</div>
          </div>
        </div>
      )}

      {/* BLE SCANNER, CLEAN NAME FILTER & REFRESH MODAL */}
      {isBleModalOpen && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsBleModalOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Bluetooth BLE Beacon Scanner"
        >
          <div className="w-full max-w-[420px] bg-[#111622] border border-white/[0.12] rounded-2xl shadow-2xl overflow-hidden flex flex-col">
            <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-sky-400/15 border border-sky-400/30 flex items-center justify-center shrink-0">
                  <Bluetooth className="w-4 h-4 text-sky-400" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm font-bold text-white truncate">Bluetooth Beacon Scanner</h2>
                  <p className="text-[11px] text-slate-400 truncate">
                    Filter clean device names &amp; refresh live signal
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={refreshHardwareBle}
                  disabled={bleBusy}
                  aria-label="Refresh Bluetooth devices"
                  title="Refresh paired device & signal"
                  className="w-10 h-10 rounded-xl bg-[#0D121D] hover:bg-slate-800 disabled:opacity-60 text-sky-400 border border-white/[0.08] flex items-center justify-center transition-colors"
                >
                  <RefreshCw className={`w-4 h-4 ${bleBusy ? 'animate-spin' : ''}`} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setIsBleModalOpen(false)}
                  aria-label="Close Bluetooth scanner"
                  className="w-10 h-10 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="p-4 space-y-3.5 max-h-[75dvh] overflow-y-auto">
              {/* Scan Filter Mode (Eliminates Unknown/Hex Device Spam) */}
              <div className="space-y-2">
                <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                  Device Filter Before Pairing
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setBleScanMode('beacons')}
                    className={`min-h-[40px] px-2 rounded-xl text-[11px] font-semibold border transition-colors ${
                      bleScanMode === 'beacons'
                        ? 'bg-sky-400 text-slate-950 border-sky-300'
                        : 'bg-[#0D121D] text-slate-300 border-white/[0.08] hover:border-white/[0.2]'
                    }`}
                  >
                    Named / Beacons
                  </button>
                  <button
                    type="button"
                    onClick={() => setBleScanMode('prefix')}
                    className={`min-h-[40px] px-2 rounded-xl text-[11px] font-semibold border transition-colors ${
                      bleScanMode === 'prefix'
                        ? 'bg-sky-400 text-slate-950 border-sky-300'
                        : 'bg-[#0D121D] text-slate-300 border-white/[0.08] hover:border-white/[0.2]'
                    }`}
                  >
                    By Name Prefix
                  </button>
                  <button
                    type="button"
                    onClick={() => setBleScanMode('all')}
                    className={`min-h-[40px] px-2 rounded-xl text-[11px] font-semibold border transition-colors ${
                      bleScanMode === 'all'
                        ? 'bg-sky-400 text-slate-950 border-sky-300'
                        : 'bg-[#0D121D] text-slate-300 border-white/[0.08] hover:border-white/[0.2]'
                    }`}
                  >
                    All Nearby
                  </button>
                </div>

                {bleScanMode === 'prefix' && (
                  <input
                    type="text"
                    value={bleNamePrefix}
                    onChange={(e) => setBleNamePrefix(e.target.value)}
                    placeholder="e.g. ESP, Beacon, Galaxy, iPhone..."
                    aria-label="Bluetooth device name prefix filter"
                    className="w-full min-h-[44px] bg-[#0D121D] border border-white/[0.12] focus:border-sky-400 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus-visible:outline-none"
                  />
                )}

                <p className="text-[11px] text-slate-400 leading-snug">
                  {bleScanMode === 'beacons'
                    ? 'Hides anonymous MAC/hex packets and shows standard BLE beacons & GATT devices.'
                    : bleScanMode === 'prefix'
                      ? 'Only shows devices whose Bluetooth name starts with your prefix.'
                      : 'Lists every nearby Bluetooth packet (including unnamed devices).'}
                </p>

                <button
                  type="button"
                  disabled={bleBusy || (bleScanMode === 'prefix' && !bleNamePrefix.trim())}
                  onClick={() => void scanAndPairHardwareBle()}
                  className="w-full min-h-[44px] px-4 rounded-xl bg-sky-400 hover:bg-sky-300 disabled:opacity-50 text-slate-950 text-xs font-bold flex items-center justify-center gap-2 transition-colors"
                >
                  <Bluetooth className="w-4 h-4" aria-hidden="true" />
                  <span>{bleBusy ? 'Scanning...' : 'Scan & Pair Device'}</span>
                </button>
              </div>

              {bleStatusNote && (
                <div className="px-3 py-2 rounded-xl bg-[#0D121D] border border-white/[0.08] text-[11px] text-slate-300">
                  {bleStatusNote}
                </div>
              )}

              {/* Active Paired Device with Clean Resolved Metadata & Friendly Rename */}
              {blePairedDevice && (
                <div className="p-3.5 rounded-xl bg-[#0D121D] border border-emerald-500/35 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-white truncate">
                        {blePairedDevice.displayName}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                        {[
                          blePairedDevice.manufacturer,
                          blePairedDevice.model,
                          blePairedDevice.batteryPct !== null ? `${blePairedDevice.batteryPct}% bat` : null,
                          blePairedDevice.rssi !== null ? `${blePairedDevice.rssi} dBm` : null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || 'Active BLE Beacon'}
                      </div>
                    </div>
                    <span className="text-[10px] font-mono text-emerald-400 shrink-0">
                      {blePairedDevice.lastUpdated}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={bleCustomAlias}
                      onChange={(e) => setBleCustomAlias(e.target.value)}
                      placeholder="Friendly beacon name..."
                      aria-label="Friendly beacon name"
                      className="flex-1 min-w-0 min-h-[38px] bg-[#111622] border border-white/[0.1] rounded-lg px-2.5 text-xs text-white focus-visible:outline-none focus-visible:border-sky-400"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const clean = bleCustomAlias.trim();
                        if (!clean) return;
                        setBleDeviceName(clean);
                        setBlePairedDevice((prev) => (prev ? { ...prev, displayName: clean } : prev));
                      }}
                      className="min-h-[38px] px-3 rounded-lg bg-[#182133] hover:bg-slate-800 text-xs font-semibold text-sky-300 border border-white/[0.08]"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={disconnectHardwareBle}
                      className="min-h-[38px] px-2.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-xs font-semibold text-rose-300 border border-rose-500/30"
                    >
                      Unpair
                    </button>
                  </div>
                </div>
              )}

              {/* Saved Devices Quick Refresh List */}
              {bleKnownDevices.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                    Paired Browser Devices ({bleKnownDevices.length})
                  </div>
                  {bleKnownDevices.map((d) => (
                    <div
                      key={d.id}
                      className="px-3 py-2 rounded-xl bg-[#0D121D] border border-white/[0.08] flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="text-slate-200 font-medium truncate">{d.displayName}</span>
                      <span className="text-[10px] font-mono text-slate-400 shrink-0">
                        {d.connected ? 'Connected' : d.lastUpdated}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
