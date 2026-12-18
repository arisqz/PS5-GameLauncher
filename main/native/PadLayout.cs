// SPDX-License-Identifier: AGPL-3.0-only
// Compile settings once. The polling threads only read immutable layouts and
// transform value types. Physical state always stays in the launcher’s hands.
using System;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace PS5GameLauncher
{
    internal sealed class PadLayout
    {
        // XInput positions, plus touch click and the two analog triggers.
        const uint Touch = 65536, LT = 131072, RT = 262144;
        static readonly string[] Names = { "up", "down", "left", "right", "start", "back", "ls", "rs", "lb", "rb", "a", "b", "x", "y", "touch", "lt", "rt" };
        static readonly uint[] Bits = { 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 4096, 8192, 16384, 32768, Touch, LT, RT };
        static readonly uint[] Sony = { 1, 2, 4, 8, 8192, 4096, 16384, 32768, 256, 512, 32, 64, 16, 128, 131072, 1024, 2048 };
        readonly uint[] targets = new uint[15];
        readonly Stick left, right;
        readonly Trigger lt, rt;
        public bool LeftCommands { get { return left.Commands; } }
        public bool RightCommands { get { return right.Commands; } }
        public int LeftRelease { get { return lt.Identity ? 24 : 0; } }
        public int RightRelease { get { return rt.Identity ? 24 : 0; } }

        static readonly Map Empty = new Map();
        static object Get(Map m, string key) { object v; return m.TryGetValue(key, out v) ? v : null; }
        static Map Child(Map m, string key) { return Get(m, key) as Map ?? Empty; }
        static double Num(Map m, string k, double fallback, double min, double max)
        {
            var v = Get(m, k);
            if (!(v is int || v is long || v is double || v is decimal)) return fallback;
            double n = Convert.ToDouble(v);
            return Double.IsNaN(n) ? fallback : Math.Min(max, Math.Max(min, n));
        }
        static bool Yes(Map m, string k) { return true.Equals(Get(m, k)); }
        static uint Target(Map m, string k, uint fallback)
        {
            var name = Get(m, k) as string;
            int i = Array.IndexOf(Names, name);
            return i >= 0 ? Bits[i] : name == "off" ? 0 : fallback;
        }
        public static PadLayout Read(object layouts, string family)
        {
            var m = Child(layouts as Map ?? Empty, family);
            return m.Count == 0 || Yes(m, "disabled") ? null : new PadLayout(m);
        }
        PadLayout(Map m)
        {
            var buttons = Child(m, "buttons");
            for (int i = 0; i < targets.Length; ++i) targets[i] = Target(buttons, Names[i], Bits[i]);
            left = new Stick(Child(m, "left"), 1);
            right = new Stick(Child(m, "right"), 2);
            lt = new Trigger(Child(m, "lt"), LT);
            rt = new Trigger(Child(m, "rt"), RT);
        }

        public struct Frame
        {
            public uint Buttons;
            public byte L, R;
            public double LX, LY, RX, RY; // positive Y is up, full scale [-1,1]
            public void Press(uint target, byte amount)
            {
                if (target == LT) L = Math.Max(L, amount);
                else if (target == RT) R = Math.Max(R, amount);
                else Buttons |= target;
            }
        }

        // Separate negative and positive ranges preserve every signed stick value.
        public static double Unit(int n, int scale) { return n / (double)(n < 0 ? scale : scale - 1); }
        public static int Axis(double n, int scale) { return (int)Math.Round(Clamp(n) * (n < 0 ? scale : scale - 1)); }
        static double Clamp(double x) { return Math.Min(1, Math.Max(-1, x)); }
        static double Length(double x, double y) { return Math.Sqrt(x * x + y * y); }

        public Frame Apply(Frame f)
        {
            var o = new Frame();
            for (int i = 0; i < targets.Length; ++i)
                if ((f.Buttons & Bits[i]) != 0) o.Press(targets[i], 255);
            left.Apply(f.LX, f.LY, ref o);
            right.Apply(f.RX, f.RY, ref o);
            lt.Apply(f.L, ref o);
            rt.Apply(f.R, ref o);
            // Opposing directions cancel. Never synthesize a Guide command.
            if ((o.Buttons & 3) == 3) o.Buttons &= ~3u;
            if ((o.Buttons & 12) == 12) o.Buttons &= ~12u;
            return o;
        }

        public static Frame FromSony(sbyte lx, sbyte ly, sbyte rx, sbyte ry, uint buttons, byte dpad, byte l, byte r)
        {
            var f = new Frame { LX = Unit(lx, 128), LY = -Unit(ly, 128), RX = Unit(rx, 128), RY = -Unit(ry, 128), L = l, R = r, Buttons = dpad };
            for (int i = 4; i < Names.Length - 2; ++i)
                if ((buttons & Sony[i]) != 0) f.Buttons |= Bits[i];
            return f;
        }

        public static ushort Ds4Buttons(Frame f)
        {
            uint b = (f.Buttons & Touch) != 0 ? 2u : 0u;
            for (int i = 4; i < Names.Length - 3; ++i)
                if ((f.Buttons & Bits[i]) != 0) b |= Sony[i];
            if (f.L > 0) b |= 1024;
            if (f.R > 0) b |= 2048;
            return (ushort)b;
        }

        public void PlayStation(ref sbyte lx, ref sbyte ly, ref sbyte rx, ref sbyte ry,
            ref uint buttons, ref byte dpad, ref byte l, ref byte r)
        {
            var o = Apply(FromSony(lx, ly, rx, ry, buttons, dpad, l, r));
            lx = (sbyte)Axis(o.LX, 128); ly = (sbyte)Axis(-o.LY, 128);
            rx = (sbyte)Axis(o.RX, 128); ry = (sbyte)Axis(-o.RY, 128);
            dpad = (byte)(o.Buttons & 15);
            uint b = buttons & ~0x3fff0u; // preserve Edge and other extra bits
            for (int i = 4; i < targets.Length; ++i)
                if ((o.Buttons & Bits[i]) != 0) b |= Sony[i];
            if (lt.Identity && l == o.L ? (buttons & 1024) != 0 : o.L > 0) b |= 1024;
            if (rt.Identity && r == o.R ? (buttons & 2048) != 0 : o.R > 0) b |= 2048;
            buttons = b;
            l = o.L; r = o.R;
        }

        // Inner and buffer are independent lower bounds on physical travel.
        // Anti-deadzone raises the first nonzero output, never the resting value.
        class Response
        {
            readonly double start, end, floor, ceiling, power;
            protected readonly bool raw;
            public Response(Map m)
            {
                start = Math.Max(Num(m, "inner", 0, 0, 99), Num(m, "buffer", 0, 0, 99)) / 100;
                end = Num(m, "outer", 100, start * 100 + 1, 100) / 100;
                ceiling = Num(m, "max", 100, 1, 100) / 100;
                floor = Math.Min(ceiling, Num(m, "anti", 0, 0, 100) / 100);
                switch (Get(m, "curve") as string)
                {
                    case "aggressive": power = 0.5; break;
                    case "relaxed": power = 1.5; break;
                    case "wide": power = 2; break;
                    case "extraWide": power = 3; break;
                    case "custom": power = Num(m, "power", 100, 10, 400) / 100; break;
                    default: power = 1; break;
                }
                raw = start == 0 && end == 1 && ceiling == 1 && floor == 0 && power == 1;
            }
            protected double Shape(double v, double edge = 1)
            {
                // In square mode the physical outer circle intersects each ray
                // at a different distance along its dominant axis. Keep the
                // center square, reserving travel even at extreme inner settings.
                double limit = end * edge;
                double inner = Math.Min(start, limit * .99);
                if (v <= inner) return 0;
                if (v >= limit) return ceiling;
                double x = (v - inner) / (limit - inner);
                return floor + (ceiling - floor) * (power == 1 ? x : Math.Pow(x, power));
            }
        }

        sealed class Trigger : Response
        {
            readonly uint output, soft, full;
            readonly double threshold, click;
            public readonly bool Identity;
            public Trigger(Map m, uint source) : base(m)
            {
                output = Target(m, "output", source);
                soft = Target(m, "soft", 0);
                full = Target(m, "full", 0);
                threshold = Num(m, "threshold", 15, 1, 100) / 100;
                click = Num(m, "click", 95, 1, 100) / 100;
                Identity = raw && output == source && soft == 0 && full == 0;
            }
            public void Apply(byte value, ref Frame o)
            {
                double position = Shape(value / 255.0);
                if (output == LT || output == RT) o.Press(output, (byte)Math.Round(position * 255));
                else if (position >= threshold) o.Press(output, 255);
                if (position >= threshold) o.Press(soft, 255);
                if (position >= click) o.Press(full, 255);
            }
        }

        sealed class Stick : Response
        {
            readonly int output;
            readonly bool cross, square, invertRing, four, bypass;
            readonly double cos, sin, sx, sy, radius, threshold;
            readonly uint ring;
            readonly uint up, down, west, east;
            public bool Commands { get { return output == 3 || ring != 0; } }
            public Stick(Map m, int source) : base(m)
            {
                switch (Get(m, "output") as string)
                {
                    case "left": output = 1; break;
                    case "right": output = 2; break;
                    case "dpad": output = 3; break;
                    case "off": output = 0; break;
                    default: output = source; break;
                }
                var shape = Get(m, "shape") as string;
                cross = shape == "cross";
                square = shape == "square";
                double angle = Num(m, "rotation", 0, -180, 180) * Math.PI / 180;
                cos = Math.Cos(angle); sin = Math.Sin(angle);
                sx = (Yes(m, "invertX") ? -1 : 1) * Num(m, "scaleX", 100, 0, 200) / 100;
                sy = (Yes(m, "invertY") ? -1 : 1) * Num(m, "scaleY", 100, 0, 200) / 100;
                ring = Target(m, "ring", 0);
                invertRing = Yes(m, "invertRing");
                radius = Num(m, "radius", 76, 1, 100) / 100;
                threshold = Num(m, "threshold", 50, 1, 100) / 100;
                four = Yes(m, "four");
                up = Target(m, "up", 1); down = Target(m, "down", 2);
                west = Target(m, "left", 4); east = Target(m, "right", 8);
                bypass = raw && !square && shape != "circle" && sx == 1 && sy == 1 && angle == 0;
            }
            public void Apply(double x, double y, ref Frame o)
            {
                if (!bypass)
                {
                    double a = (x * cos + y * sin) * sx, b = (y * cos - x * sin) * sy;
                    if (cross)
                    {
                        x = Math.Sign(a) * Shape(Math.Abs(a));
                        y = Math.Sign(b) * Shape(Math.Abs(b));
                    }
                    else
                    {
                        double length = Length(a, b);
                        double reach = square ? Math.Max(Math.Abs(a), Math.Abs(b)) : length;
                        double scale = reach > 0 ? Shape(reach, square ? reach / length : 1) / reach : 0;
                        x = a * scale; y = b * scale;
                    }
                }
                double distance = ring == 0 && output != 3 ? 0 :
                    square ? Math.Max(Math.Abs(x), Math.Abs(y)) : Length(x, y);
                if (ring != 0 && (distance + 1e-12 >= radius) != invertRing) o.Press(ring, 255);
                if (output == 1) { o.LX = Clamp(o.LX + x); o.LY = Clamp(o.LY + y); }
                if (output == 2) { o.RX = Clamp(o.RX + x); o.RY = Clamp(o.RY + y); }
                if (output == 3 && distance >= threshold)
                {
                    double ax = Math.Abs(x), ay = Math.Abs(y);
                    if (four ? ax >= ay : ax > ay * 0.41421356) o.Press(x < 0 ? west : east, 255);
                    if (four ? ay > ax : ay > ax * 0.41421356) o.Press(y < 0 ? down : up, 255);
                }
            }
        }
    }
}
