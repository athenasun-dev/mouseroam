// SPDX-License-Identifier: MPL-2.0
#pragma once
#include "NativeLocalization.hpp"
#include <wtypes.h>
#include <gdiplus.h>
#include <algorithm>
#include <cmath>
#include <memory>

class LaunchView {
    std::unique_ptr<Gdiplus::Image> sky, mo;
    ULONGLONG began = 0;
    bool motion = true;
public:
    bool active = false;
    bool dark = false;
    ULONGLONG age() const { return GetTickCount64()-began; }
    void start(const std::filesystem::path& ui) {
        sky = std::make_unique<Gdiplus::Image>((ui / L"dawn.jpg").c_str());
        mo = std::make_unique<Gdiplus::Image>((ui / L"mo.png").c_str());
        BOOL enabled = TRUE;
        SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION,0,&enabled,0);
        motion = enabled;
        began = GetTickCount64();
        active = true;
    }
    void stop() {
        active = false;
        sky.reset();
        mo.reset();
    }
    void paint(HWND window, const wchar_t* phase, LONG inset) {
        using namespace Gdiplus;
        PAINTSTRUCT ps{};
        HDC dc = BeginPaint(window,&ps);
        RECT r{};
        GetClientRect(window,&r);
        if (r.right>0 && r.bottom>0) {
            Bitmap buffer(r.right,r.bottom);
            Graphics g(&buffer);
            g.SetSmoothingMode(SmoothingModeAntiAlias);
            g.SetInterpolationMode(InterpolationModeHighQualityBilinear);
            g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
            float w = float(r.right), h = float(r.bottom);
            const Color top = dark ? Color(35,38,64) : Color(237,241,255);
            g.Clear(top);
            float dpi = GetDpiForWindow(window)/96.f;
            float k = std::min({dpi,w/730,h/570});
            // Match the page's center/cover crop and title tint in physical pixels.
            const float content = std::max(1.f,h-inset);
            const RectF viewport(0.f,float(inset),w,content);
            g.SetClip(viewport);
            if (sky->GetWidth() && sky->GetHeight()) {
                float s = std::max(w/sky->GetWidth(),content/sky->GetHeight());
                float sw=sky->GetWidth()*s, sh=sky->GetHeight()*s;
                g.DrawImage(sky.get(),RectF((w-sw)/2,inset+(content-sh)/2,sw,sh));
            }
            if (dark) {
                LinearGradientBrush tint(viewport,Color(191,22,24,45),Color(204,20,23,55),LinearGradientModeVertical);
                g.FillRectangle(&tint,viewport);
            }
            const RectF band(0.f,float(inset),w,100*dpi);
            LinearGradientBrush fade(band,top,Color(0,top.GetR(),top.GetG(),top.GetB()),LinearGradientModeVertical);
            g.FillRectangle(&fade,band);
            g.ResetClip();
            float x=w/2, y=h/2;
            const auto ms = age();
            const float alpha = motion ? std::min(1.f,0.4f+ms/200.f) : 1.f;
            const Color ink = dark ? Color(245,245,255) : Color(20,23,43);
            auto text = [&](const wchar_t* str, float offset, float size, int style) {
                Font font(L"Segoe UI",size*k,style,UnitPixel);
                StringFormat fmt;
                fmt.SetAlignment(StringAlignmentCenter);
                fmt.SetLineAlignment(StringAlignmentCenter);
                SolidBrush brush(Color(BYTE(255*alpha),ink.GetR(),ink.GetG(),ink.GetB()));
                g.DrawString(str,-1,&font,PointF(x,y+offset*k),&fmt,&brush);
            };
            const RectF logo(x-74*k,y-156*k,148*k,148*k);
            if (mo->GetWidth()) {
                ColorMatrix matrix = {{{1,0,0,0,0},{0,1,0,0,0},{0,0,1,0,0},{0,0,0,alpha,0},{0,0,0,0,1}}};
                ImageAttributes attributes;
                attributes.SetColorMatrix(&matrix);
                g.DrawImage(mo.get(),logo,0.f,0.f,float(mo->GetWidth()),float(mo->GetHeight()),UnitPixel,&attributes);
                if (motion && ms%3700>=1400 && ms%3700<1540) {
                    SolidBrush lid(Color(24,24,24));
                    for (auto eye : {PointF(.463f,.41f),PointF(.619f,.465f)})
                        g.FillEllipse(&lid,logo.X+logo.Width*(eye.X-.074f),logo.Y+logo.Height*(eye.Y-.074f),22*k,22*k);
                }
            }
            text(L"MouseRoam",31,46,FontStyleBold);
            text(mrText(L"一只鼠标，穿越每块屏幕。还有一只猫在值班。"),75,20,FontStyleRegular);
            for(int i=-1;i<=1;++i) {
                float pulse = motion ? .55f+.4f*std::cos(ms*.005f-i*1.7f) : .65f;
                SolidBrush dot(Color(BYTE(255*pulse*alpha),90,115,255));
                g.FillEllipse(&dot,x+(21*i-6)*k,y+115*k,12*k,12*k);
            }
            if (ms>=3000) text(phase,158,14,FontStyleRegular);
            Graphics screen(dc);
            screen.DrawImage(&buffer,0,0);
        }
        EndPaint(window,&ps);
    }
};
