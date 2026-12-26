/**
 * The home sphere's light and orbits. The stage lays the moving particles over
 * the core, so the same illustration also works before WebGL starts or without it.
 */
export default function HomeOrbit() {
  return (
    <>
      <svg className="orbit-waves" viewBox="0 0 1440 320" preserveAspectRatio="none" fill="none">
        <defs>
          <linearGradient id="wave-light">
            <stop stopColor="#829cff" />
            <stop offset=".35" stopColor="#9765ff" />
            <stop offset=".65" stopColor="#677fff" />
            <stop offset="1" stopColor="#da91f4" />
          </linearGradient>
        </defs>
        <g stroke="url(#wave-light)" strokeWidth=".8">
          {Array.from({ length: 27 }, (_, i) => (
            <path
              key={i}
              d={`M-10 ${32 + i * 7} C274 ${90 + i * 11.5} 470 ${380 - i * 14} 720 160 S1166 ${230 - i * 9} 1450 ${295 - i * 5}`}
            />
          ))}
        </g>
      </svg>

      <div className="orbit-core" />
      <svg className="orbit-tracks" viewBox="-240 -120 480 240" fill="none">
        <defs>
          <linearGradient id="orbit-light" x2="1" y2="1">
            <stop stopColor="#9674ff" />
            <stop offset=".5" stopColor="#fff" />
            <stop offset="1" stopColor="#879fff" />
          </linearGradient>
          <path id="orbit-star" d="M0 -7 Q.5 -.5 6 0 Q.5 .5 0 7 Q-.5 .5 -6 0 Q-.5 -.5 0 -7" />
        </defs>
        <g transform="rotate(-19)">
          <ellipse rx="181" ry="45" stroke="url(#orbit-light)" strokeWidth="1.4" />
          <path d="M-181 0a181 45 0 0 0 362 0" stroke="white" strokeWidth="1.3" />
          <ellipse rx="199" ry="52" stroke="currentColor" strokeOpacity=".45" strokeWidth=".7" />
          <circle cx="-174" cy="12.4" r="4.2" fill="#8654fc" />
          <circle cx="152" cy="-35" r="3.3" fill="#6589ff" />
        </g>
        <g fill="currentColor">
          <use href="#orbit-star" x="-144" y="-53" />
          <use href="#orbit-star" x="134" y="62" />
          <use href="#orbit-star" transform="translate(108 -94) scale(.7)" />
          <circle cx="-195" cy="-19" r="1.5" />
          <circle cx="-110" cy="-74" r="1.7" />
          <circle cx="-121" cy="87" r="1" />
          <circle cx="168" cy="18" r="1.7" />
          <circle cx="196" cy="-46" r="1" />
        </g>
      </svg>
    </>
  );
}
