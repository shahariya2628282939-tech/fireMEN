#pragma once
#include <stdint.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <string>
#include <deque>
#define HIGH 1
#define LOW 0
#define OUTPUT 1
#define INPUT 0
#define F(x) x
#define A0 14
#define A1 15
#define A2 16
#define A4 18
#define A5 19
#define constrain(a,lo,hi) ((a)<(lo)?(lo):((a)>(hi)?(hi):(a)))
extern unsigned long g_now;
inline unsigned long millis(){return g_now;}
inline void delay(unsigned long ms){g_now+=ms;}
extern int g_pin[32];
extern int g_adc[32];
inline void pinMode(uint8_t,uint8_t){}
inline void digitalWrite(uint8_t p,uint8_t v){g_pin[p]=v;}
inline void analogWrite(uint8_t p,int v){g_pin[p]=v;}
inline int analogRead(uint8_t p){return g_adc[p];}
struct SerialStub{
  std::deque<char> in; std::string out;
  void begin(int){}
  int available(){return (int)in.size();}
  int read(){char c=in.front();in.pop_front();return c;}
  void feed(const char*s){while(*s)in.push_back(*s++);}
  void print(const char*s){out+=s;}
  void print(int v){out+=std::to_string(v);}
  void print(char c){out+=c;}
  void println(char c){out+=c;out+='\n';}
};
extern SerialStub Serial;
