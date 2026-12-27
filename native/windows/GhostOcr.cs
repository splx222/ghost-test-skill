// Reads text from a picture with the recogniser built into Windows 10 and 11. Works offline.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;

static class GhostOcr
{
    static OcrEngine engine;

    // Lines of text with their position in the picture: { text, rect: [x, y, w, h], words: [...] }.
    public static ArrayList Read(Bitmap source, int[] region)
    {
        if (engine == null) engine = OcrEngine.TryCreateFromUserProfileLanguages() ?? OcrEngine.TryCreateFromLanguage(new Language("en-US"));
        if (engine == null) throw new Exception("Windows has no text recognition language installed (Settings > Time & language > Language)");
        Rectangle area = new Rectangle(0, 0, source.Width, source.Height);
        if (region != null) area.Intersect(new Rectangle(region[0], region[1], region[2], region[3]));
        if (area.Width < 1 || area.Height < 1) return new ArrayList();
        // Small interface text is recognised far better when enlarged.
        double k = Math.Min(2.0, Math.Min((double)OcrEngine.MaxImageDimension / area.Width, (double)OcrEngine.MaxImageDimension / area.Height));
        int w = Math.Max(40, (int)(area.Width * k)), h = Math.Max(40, (int)(area.Height * k));
        using (Bitmap b = new Bitmap(w, h, PixelFormat.Format32bppPArgb))
        {
            using (Graphics g = Graphics.FromImage(b))
            {
                g.Clear(Color.Black); g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                g.DrawImage(source, new Rectangle(0, 0, (int)(area.Width * k), (int)(area.Height * k)), area, GraphicsUnit.Pixel);
            }
            BitmapData d = b.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb); byte[] px = new byte[w * h * 4];
            for (int y = 0; y < h; y++) Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + y * (long)d.Stride), px, y * w * 4, w * 4);
            b.UnlockBits(d); for (int i = 3; i < px.Length; i += 4) px[i] = 255;
            ArrayList lines = new ArrayList();
            using (SoftwareBitmap sb = SoftwareBitmap.CreateCopyFromBuffer(Windows.Security.Cryptography.CryptographicBuffer.CreateFromByteArray(px), BitmapPixelFormat.Bgra8, w, h, BitmapAlphaMode.Premultiplied))
            {
                IAsyncOperation<OcrResult> op = engine.RecognizeAsync(sb); DateTime end = DateTime.UtcNow.AddSeconds(15);
                while (op.Status == AsyncStatus.Started) { if (DateTime.UtcNow > end) throw new Exception("text recognition timed out"); Thread.Sleep(5); }
                foreach (OcrLine l in op.GetResults().Lines)
                {
                    ArrayList words = new ArrayList(); Rectangle all = Rectangle.Empty;
                    foreach (OcrWord o in l.Words)
                    {
                        Rectangle r = new Rectangle(area.X + (int)(o.BoundingRect.X / k), area.Y + (int)(o.BoundingRect.Y / k), (int)(o.BoundingRect.Width / k), (int)(o.BoundingRect.Height / k));
                        all = all.IsEmpty ? r : Rectangle.Union(all, r); Dictionary<string, object> x = new Dictionary<string, object>(); x["text"] = o.Text; x["rect"] = new int[] { r.X, r.Y, r.Width, r.Height }; words.Add(x);
                    }
                    Dictionary<string, object> line = new Dictionary<string, object>(); line["text"] = l.Text; line["rect"] = new int[] { all.X, all.Y, all.Width, all.Height }; line["words"] = words; lines.Add(line);
                }
            }
            return lines;
        }
    }
}
