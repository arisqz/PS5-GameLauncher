// Run main\native\build.cmd test-layout then dist\PadLayoutTests.exe.
// Uses synthetic reports only. No driver, device changes or open game needed.
using System;
using System.Reflection;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;
using F = PS5GameLauncher.PadLayout.Frame;

namespace PS5GameLauncher
{
    static class PadLayoutTests
    {
        static void Check(bool ok, string name)
        {
            if (!ok) throw new Exception(name);
        }
        static PadLayout Layout(string s)
        {
            return PadLayout.Read(new JavaScriptSerializer().Deserialize<Map>("{'xbox':" + s + "}"), "xbox");
        }
        static object Call(string method, params object[] args)
        {
            return typeof(Passthrough).GetMethod(method, BindingFlags.Static | BindingFlags.NonPublic).Invoke(null, args);
        }
        static void TestFrame()
        {
            // Software-only frames, no desktop capture or additional helper process.
            var type = typeof(WindowShot).GetNestedType("RECT", BindingFlags.NonPublic);
            var rect = Activator.CreateInstance(type);
            type.GetField("R").SetValue(rect, 192);
            type.GetField("B").SetValue(rect, 108);
            var blank = typeof(WindowShot).GetMethod("Blank", BindingFlags.NonPublic | BindingFlags.Static);
            using (var bmp = new Windows.Graphics.Imaging.SoftwareBitmap(Windows.Graphics.Imaging.BitmapPixelFormat.Bgra8, 192, 108))
            {
                var pixels = new byte[192 * 108 * 4];
                for (int i = 3; i < pixels.Length; i += 4) pixels[i] = 255;
                for (int test = 0; test < 2; test++)
                {
                    using (var writer = new Windows.Storage.Streams.DataWriter())
                    {
                        writer.WriteBytes(pixels);
                        bmp.CopyFromBuffer(writer.DetachBuffer());
                    }
                    Check((bool)blank.Invoke(null, new object[]{ bmp, rect }) == (test == 0), "capture client black/dark detail");
                    for (int i = 0; i < pixels.Length / 4; i += 4) pixels[i] = 12;
                }
            }
        }

        static void Main()
        {
            TestFrame();
            // The two readers overlap on some controllers. Their edges must
            // produce one tap, including repeated identical HID reports.
            var output = typeof(Program).GetField("stdout", BindingFlags.NonPublic | BindingFlags.Static);
            using (var stream = new System.IO.MemoryStream())
            using (var writer = new System.IO.StreamWriter(stream))
            {
                output.SetValue(null, writer);
                Pad.Update("h-fixture", 4096);
                Pad.Update("h-fixture", 4096);
                Pad.Update("x-fixture", 4096);
                Pad.Update("h-fixture", 0);
                Pad.Update("x-fixture", 0);
                writer.Flush();
                var lines = System.Text.Encoding.UTF8.GetString(stream.ToArray()).Trim().Split('\n');
                Check(lines.Length == 2 && lines[0].Contains("guideDown") && lines[1].Contains("guideUp"), "one Guide edge pair");
                output.SetValue(null, null);
            }
            Check(Pad.AudioPadProduct("HID#VID_054C&PID_09CC&MI_03") == "09cc", "DS4 audio device");
            Check(Pad.AudioPadProduct("hid#vid_054c&pid_0df2") == "0df2", "DualSense Edge audio device");
            Check(Pad.AudioPadProduct("HID#VID_3537&PID_09CC") == null && Pad.AudioPadProduct("HID#VID_045E&PID_028E") == null,
                "unrelated virtual HID devices must not be audio cleanup targets");
            Check(Pad.AudioPadProduct("HID#VID_054C&PID_0BA0") == null, "wireless adapter is excluded");
            Check(Layout("{}") == null && Layout("{disabled:true}") == null, "raw bypass");
            var swap = Layout("{buttons:{a:'b',b:'a',up:'lt',x:'off'}}");
            var mapped = swap.Apply(new F { Buttons = 4096 | 16384 | 1 | 8, L = 100 });
            Check(mapped.Buttons == (8192 | 8) && mapped.L == 255, "simultaneous mappings");
            Check(swap.Apply(new F { Buttons = 8192 }).Buttons == 4096, "swap is simultaneous");
            for (int i = -32768; i < 32768; i++)
            {
                double x = PadLayout.Unit(i, 32768);
                Check(PadLayout.Axis(swap.Apply(new F { LX = x, LY = 1 }).LX, 32768) == i, "Xbox precision");
            }
            var cross = Layout("{left:{shape:'cross',inner:20}}");
            var square = Layout("{left:{shape:'square',inner:20}}");
            var circle = Layout("{left:{shape:'circle',inner:20}}");
            var offset = new F { LX = 0.6, LY = 0.15 };
            Check(cross.Apply(offset).LY == 0 && square.Apply(offset).LY > 0, "cross versus square");
            offset.LX = 0.15;
            Check(square.Apply(offset).LX == 0 && circle.Apply(offset).LX > 0, "square versus circle");
            var squareBoth = Layout("{left:{shape:'square'},right:{shape:'square',inner:15,outer:90,anti:10,max:80,curve:'wide'}}");
            for (int degree = 0; degree < 360; degree++)
            {
                double rad = degree * Math.PI / 180, x = Math.Cos(rad), y = Math.Sin(rad);
                var edge = squareBoth.Apply(new F { LX = x, LY = y, RX = .9*x, RY = .9*y });
                Check(Math.Abs(Math.Max(Math.Abs(edge.LX), Math.Abs(edge.LY)) - 1) < 1e-9, "circular input reaches square edge");
                Check(Math.Abs(Math.Max(Math.Abs(edge.RX), Math.Abs(edge.RY)) - .8) < 1e-9, "custom outer and maximum");
                Check(Math.Abs(edge.LX*y - edge.LY*x) < 1e-9, "square preserves direction");
            }
            Check(squareBoth.Apply(new F { LX = .5, LY = .5 }).LX > .707, "square diagonal expansion");
            Check(square.Apply(new F { LX = .2, LY = .2 }).LX == 0, "square inner corners");
            Check(squareBoth.Apply(new F { LX = 0, LY = 0 }).LX == 0, "square center");
            var anti = Layout("{right:{buffer:10,anti:25,outer:80,max:90,ring:'ls',radius:70}}");
            Check(anti.Apply(new F { RX = .1 }).RX == 0, "buffer");
            Check(anti.Apply(new F { RX = .101 }).RX > 0.25, "anti");
            var ring = anti.Apply(new F { RX = -.8 });
            Check(ring.RX == -.9 && ring.Buttons == 64, "outer and ring");
            Check(Layout("{left:{ring:'rs',invertRing:true}}").Apply(new F()).Buttons == 128, "inverted ring");
            Check(Layout("{left:{output:'dpad'}}").Apply(new F { LX = 1, LY = 1 }).Buttons == 9, "8-way");
            Check(Layout("{left:{output:'dpad',four:true}}").Apply(new F { LX = 1, LY = 1 }).Buttons == 8, "4-way");
            Check(Layout("{left:{output:'dpad',up:'a',right:'rt'}}").Apply(new F { LX = 1, LY = 1 }).R == 255, "custom directions");
            Check(Layout("{left:{output:'right',rotation:90,invertY:true}}").Apply(new F { LX = 1 }).RY == 1, "rotation");
            foreach (var name in new[] { "linear", "relaxed", "aggressive", "wide", "extraWide", "custom" })
            {
                var layout = Layout("{left:{curve:'" + name + "',power:240}}");
                double last = 0;
                for (int i = 0; i <= 1000; i++)
                {
                    double y = layout.Apply(new F { LX = i / 1000.0 }).LX;
                    Check(y >= last && y <= 1, "monotonic response");
                    last = y;
                }
                Check(last == 1, "full response");
            }
            var triggers = Layout("{lt:{output:'rt',soft:'a',full:'b'},rt:{output:'off'}}");
            var half = triggers.Apply(new F { L = 128, R = 255 });
            Check(half.R == 128 && half.L == 0 && half.Buttons == 4096, "analog + soft pull");
            Check(triggers.Apply(new F { L = 255 }).Buttons == 12288, "full pull");
            Check(Layout("{left:{inner:100,outer:-1,curve:'custom',power:null}}").Apply(new F { LX = 1 }).LX == 1, "invalid config");

            var xType = typeof(Passthrough).GetNestedType("Lib", BindingFlags.NonPublic).GetNestedType("X360State");
            var xbox = Activator.CreateInstance(xType);
            xType.GetField("Buttons").SetValue(xbox, 4096u);
            xType.GetField("LX").SetValue(xbox, (short)-32001);
            xType.GetField("RX").SetValue(xbox, (short)32767);
            var xOut = Call("MapXbox", xbox, swap);
            Check((uint)xType.GetField("Buttons").GetValue(xOut) == 8192, "XInput swap");
            Check((short)xType.GetField("LX").GetValue(xOut) == -32001, "XInput signed precision");
            var json = new JavaScriptSerializer();
            var req = json.Deserialize<Map>("{family:'xbox',layouts:{xbox:{buttons:{a:'x'},left:{ring:'b'}},ps:{left:{ring:'b'}}}}");
            Passthrough.SetLayouts(req);
            var virtualType = typeof(Passthrough).GetNestedType("Virtual", BindingFlags.NonPublic);
            var virtualXbox = Activator.CreateInstance(virtualType, true);
            virtualType.GetField("XSlot").SetValue(virtualXbox, 0);
            virtualType.GetField("XLast").SetValue(virtualXbox, xbox);
            Call("Hold", virtualXbox);
            var blocked = Call("HeldX", virtualXbox, xbox);
            Check((short)xType.GetField("LX").GetValue(blocked) == 0 && (short)xType.GetField("RX").GetValue(blocked) == 32767, "only block command stick");
            var pads = (System.Collections.IDictionary)typeof(Passthrough).GetField("XboxPads", BindingFlags.NonPublic | BindingFlags.Static).GetValue(null);
            pads.Add(0, virtualXbox);
            var preview = json.Deserialize<Map>(json.Serialize(Passthrough.Preview(req)));
            Check(Convert.ToUInt32(((Map)preview["output"])["Buttons"]) == (8192 | 16384), "preview reports mapped input");
            xType.GetField("LX").SetValue(xbox, (short)23170);
            xType.GetField("LY").SetValue(xbox, (short)23170);
            virtualType.GetField("XLast").SetValue(virtualXbox, xbox);
            var sqPreview = json.Deserialize<Map>(json.Serialize(Passthrough.Preview(json.Deserialize<Map>(
                "{family:'xbox',layouts:{xbox:{left:{shape:'square'}}}}"))));
            var mappedStick = (Map)sqPreview["output"];
            Check(Convert.ToDouble(mappedStick["LX"]) > .9999 && Convert.ToDouble(mappedStick["LY"]) > .9999, "live square preview");
            var diagonal = Call("MapXbox", xbox, squareBoth);
            Check((short)xType.GetField("LX").GetValue(diagonal) == 32767 && (short)xType.GetField("LY").GetValue(diagonal) == 32767,
                "virtual Xbox reaches square corner");
            var ds4 = Call("XboxToDs4", xbox, squareBoth);
            var dType = ds4.GetType();
            Check((sbyte)dType.GetField("LX").GetValue(ds4) == 127 && (sbyte)dType.GetField("LY").GetValue(ds4) == -128,
                "virtual DS4 reaches the same upper-right corner with Xbox square mapping");
            Check((ushort)dType.GetField("Buttons").GetValue(ds4) == 32, "Xbox A goes to DS4 cross");
            var alt = Activator.CreateInstance(xType);
            xType.GetField("Buttons").SetValue(alt, 4096u | 16u | 4u | 1u);
            xType.GetField("LT").SetValue(alt, (byte)145);
            var remapped = Call("XboxToDs4", alt, Layout("{buttons:{a:'b'}}"));
            Check((ushort)dType.GetField("Buttons").GetValue(remapped) == (64 | 8192 | 1024), "DS4 remapped circle, options and L2");
            Check((byte)dType.GetField("DPad").GetValue(remapped) == 5 && (byte)dType.GetField("L2").GetValue(remapped) == 145,
                "DS4 diagonal D-pad and analog L2");
            var rawDs4 = Call("XboxToDs4", xbox, null);
            Check((sbyte)dType.GetField("LX").GetValue(rawDs4) == 90 && (sbyte)dType.GetField("LY").GetValue(rawDs4) == -91,
                "DS4 bypass preserves circular input and converts the Y axis once");
            var neutral = Call("XboxToDs4", Activator.CreateInstance(xType), squareBoth);
            Check((sbyte)dType.GetField("LX").GetValue(neutral) == 0 && (sbyte)dType.GetField("LY").GetValue(neutral) == 0
                && (ushort)dType.GetField("Buttons").GetValue(neutral) == 0, "DS4 neutral input stays centered");
            var sonyStick = new byte[33];
            sonyStick[0] = sonyStick[1] = 90;
            var mappedSony = (byte[])Call("MapSonyFrame", sonyStick, squareBoth);
            Check(mappedSony[0] == 127 && mappedSony[1] == 127, "virtual PlayStation reaches square corner");
            pads.Clear();
            // USB and Bluetooth paths, direct and translated DualSense reports.
            var usb = new byte[64];
            usb[0] = 1; usb[1] = 0; usb[2] = 255; usb[3] = usb[4] = 128;
            usb[8] = 0x21; usb[10] = 0x83; usb[16] = 99;
            var bt = new byte[78];
            bt[0] = 0x31;
            Array.Copy(usb, 1, bt, 2, 63);
            var shortBt = new byte[78];
            shortBt[0] = 1;
            shortBt[1] = shortBt[2] = shortBt[3] = shortBt[4] = 128;
            shortBt[5] = 0x28; shortBt[7] = 1; shortBt[8] = 255;
            var shortFrame = (byte[])Call("State", shortBt, shortBt.Length, true);
            var shortRaw = (byte[])Call("RawReport", shortBt, shortBt.Length, true);
            Check(shortFrame[4] == 32 && shortFrame[6] == 0 && shortFrame[9] == 255, "padded Bluetooth report before calibration");
            Check(shortRaw[8] == 0x28 && shortRaw[10] == 0 && shortRaw[5] == 255, "short Bluetooth report reserves PS");
            foreach (var name in new[] { "IdleDualSense", "IdleDS4" })
            {
                var idle = typeof(Passthrough).GetField(name, BindingFlags.NonPublic | BindingFlags.Static).GetValue(null);
                foreach (var field in idle.GetType().GetFields(BindingFlags.Instance | BindingFlags.Public))
                    Check(Convert.ToInt32(field.GetValue(idle)) == (field.Name == "AccelZ" ? -8192 : 0), "muted state " + field.Name);
            }
            foreach (var report in new[] { usb, bt })
            {
                var frame = (byte[])Call("State", report, report.Length, report == bt);
                var raw = (byte[])Call("RawReport", report, report.Length, report == bt);
                var ds = Call("DsStateOf", raw);
                var b = (uint)ds.GetType().GetField("Buttons").GetValue(ds);
                Check(b == 0x820020 && frame[8] == 9, "Guide reserved, diagonal");
                var f = (byte[])Call("MapSonyFrame", frame, swap);
                Check(f[0] == 128 && f[1] == 127 && f[4] == 64 && f[6] == 130 && f[21] == 99, "Sony axes, touch, Edge and gyro");
                Check(frame[4] == 32 && f[8] == 8 && f[9] == 255 && (f[5] & 4) != 0, "physical state and digital trigger");
                var d = (byte[])Call("ToDs4", f);
                var x = (byte[])Call("ToX360", f);
                Check(d[4] == 66 && d[7] == 255 && x[1] == 32 && x[4] == 255, "DS4 and Xbox output");
                var type = typeof(Passthrough).GetNestedType("Virtual", BindingFlags.NonPublic);
                var pad = Activator.CreateInstance(type, true);
                type.GetField("Last").SetValue(pad, frame);
                Call("Hold", pad);
                var held = (byte[])Call("Held", pad, frame);
                var quiet = (byte[])Call("MapSonyFrame", held, swap);
                Check(quiet[4] == 0 && quiet[9] == 0 && quiet[0] == 0, "unmute suppresses held buttons and command stick");
                Call("Held", pad, new byte[33]);
                Check(((byte[])Call("Held", pad, frame))[4] == 32, "released and pressed again");
            }
            Console.WriteLine("Pad layout and native report tests passed.");
        }
    }
}
