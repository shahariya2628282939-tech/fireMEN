#include "Arduino.h"
unsigned long g_now=0; int g_pin[32]={0}; int g_adc[32]; SerialStub Serial;
#include "../uno_robot/uno_robot.ino"
#include <assert.h>
static void run(unsigned long ms){ unsigned long end=g_now+ms; while(g_now<end){ g_now+=5; loop(); } }
static void sensors(int r,int f,int l){g_adc[A0]=r;g_adc[A1]=f;g_adc[A2]=l;}
#define CHECK(c) do{ if(!(c)){printf("FAIL line %d: %s\n",__LINE__,#c); fails++;} else printf("ok   %s\n",#c);}while(0)
int fails=0;
int main(){
  sensors(1023,1023,1023);
  setup();
  CHECK(mode==MODE_MANUAL);
  CHECK(g_pin[pumpPin]==0 && currentMove==MV_STOP);
  // manual: forward with lease
  Serial.feed("MODE,MANUAL\nLINK,1\nCMD,FORWARD,750\n"); run(50);
  CHECK(currentMove==MV_FORWARD && g_pin[in1]==1 && g_pin[in4]==1 && g_pin[in2]==0 && g_pin[in3]==0 && g_pin[enA]==1);
  run(900);
  CHECK(currentMove==MV_STOP);              // lease expired by itself
  // refresh keeps moving
  for(int i=0;i<6;i++){ Serial.feed("CMD,LEFT,750\n"); run(200);} 
  CHECK(currentMove==MV_LEFT && g_pin[in1]==1 && g_pin[in3]==1);
  Serial.feed("CMD,STOP\n"); run(20);
  CHECK(currentMove==MV_STOP && g_pin[enA]==0);
  // manual pump + sweep
  Serial.feed("PUMP,1\n"); run(400);
  CHECK(pumpOn && g_pin[pumpPin]==1);
  CHECK(servoAngle!=SERVO_HOME);
  Serial.feed("PUMP,0\n"); run(100);
  CHECK(!pumpOn && servoAngle==SERVO_HOME);
  // link lost in manual -> everything off
  Serial.feed("CMD,FORWARD,1500\nPUMP,1\n"); run(30);
  CHECK(currentMove==MV_FORWARD && pumpOn);
  Serial.feed("LINK,0\n"); run(30);
  CHECK(currentMove==MV_STOP && !pumpOn);
  Serial.feed("LINK,1\n"); run(30);
  // ESP32 silent for >3 s in manual
  Serial.feed("CMD,FORWARD,1500\n"); run(30);
  run(3500);
  CHECK(currentMove==MV_STOP);
  Serial.feed("HB\nLINK,1\n"); run(30);
  // movement ignored in AUTO
  Serial.feed("MODE,AUTO\nCMD,FORWARD,750\n"); run(30);
  CHECK(mode==MODE_AUTO && currentMove==MV_STOP);
  // auto: flame mid-range in front => forward
  for(int i=0;i<3;i++){ Serial.feed("HB\n"); run(5);} 
  sensors(1023,600,1023); run(30);
  CHECK(currentMove==MV_FORWARD);
  // auto: strong flame in front => stop + pump + sweep
  sensors(1023,200,1023); run(60);
  CHECK(currentMove==MV_STOP && pumpOn && autoState==AS_EXTINGUISH);
  // keep link alive while sweeping 3 s; pump should stay on while flame persists
  for(int i=0;i<30;i++){ Serial.feed("HB\n"); run(100);} 
  CHECK(pumpOn);
  // flame gone => pump off
  sensors(1023,1023,1023); for(int i=0;i<40;i++){ Serial.feed("HB\n"); run(100);} 
  CHECK(!pumpOn && currentMove==MV_STOP);
  // auto: right mid-range => back 100ms then right 200ms
  sensors(500,1023,1023); run(10);
  CHECK(currentMove==MV_BACKWARD);
  run(110);
  CHECK(currentMove==MV_RIGHT);
  sensors(1023,1023,1023);            // signal gone while turning
  run(210);
  CHECK(autoState==AS_SEARCH && currentMove==MV_STOP);
  Serial.feed("HB\n"); run(30);
  // pump safety cap: constant strong flame, keep link alive 50 s
  sensors(1023,200,1023);
  for(int i=0;i<20;i++){ Serial.feed("HB\n"); run(100);} 
  CHECK(pumpOn);
  for(int i=0;i<440;i++){ Serial.feed("HB\n"); run(100);}   // ~46 s total
  CHECK(!pumpOn);                      // 45 s cap forced it off
  for(int i=0;i<30;i++){ Serial.feed("HB\n"); run(100);}    // +3 s: still cooling down
  CHECK(!pumpOn);
  for(int i=0;i<40;i++){ Serial.feed("HB\n"); run(100);}    // cool-down over, flame persists
  CHECK(pumpOn);
  // telemetry format
  Serial.out.clear(); run(300);
  printf("telemetry sample: %s", Serial.out.substr(0,Serial.out.find('\n')+1).c_str());
  CHECK(Serial.out.rfind("T,",0)==0);
  printf("%s (%d failures)\n", fails? "FAILED":"ALL OK", fails);
  return fails;
}
