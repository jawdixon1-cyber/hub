import { MapContainer, TileLayer, Marker, Circle, Polyline, Tooltip } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

// Same zoomed-out view for every lead: Jude's home base, the service-area circle, downtown Rock Hill, and the lead's house.
const dot = (bg, label) => L.divIcon({ className: '', html: `<div style="width:16px;height:16px;border-radius:50%;background:${bg};border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.6);font:700 9px system-ui;color:#000;display:flex;align-items:center;justify-content:center">${label}</div>`, iconSize: [16, 16], iconAnchor: [8, 8] });
const DOWNTOWN = [34.9249, -81.0251];

export default function LeadAreaMap({ home, lead, miles, maxMiles = 15, far }) {
  if (!home?.lat) return null;
  const h = [home.lat, home.lng];
  return (
    <MapContainer center={h} zoom={9} zoomControl={false} scrollWheelZoom={false} dragging={false} doubleClickZoom={false} attributionControl={false} className="w-full h-56 rounded-lg" style={{ background: '#1c1c1e' }}>
      <TileLayer url="https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}" maxZoom={16} />
      <TileLayer url="https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}" maxZoom={16} />
      <Circle center={h} radius={maxMiles * 1609.34} pathOptions={{ color: '#b4ff00', weight: 1, fillOpacity: 0.06 }} />
      <Marker position={DOWNTOWN} icon={dot('#8e8e93', '')}><Tooltip direction="bottom" offset={[0, 8]} permanent className="!bg-transparent !border-0 !shadow-none !text-[10px] !text-white">Rock Hill</Tooltip></Marker>
      <Marker position={h} icon={dot('#b4ff00', '')}><Tooltip direction="top">You · {home.address}</Tooltip></Marker>
      {lead?.lat && <Polyline positions={[h, [lead.lat, lead.lng]]} pathOptions={{ color: far ? '#ef4444' : '#0a84ff', weight: 2, dashArray: '4 4' }} />}
      {lead?.lat && <Marker position={[lead.lat, lead.lng]} icon={dot(far ? '#ef4444' : '#0a84ff', '')}><Tooltip direction="top" permanent className="!text-[10px]">{miles} mi</Tooltip></Marker>}
    </MapContainer>
  );
}
