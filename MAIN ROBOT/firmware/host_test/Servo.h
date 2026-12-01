#pragma once
#include "Arduino.h"
struct Servo{int a=90; void attach(int){} void write(int v){a=v;}};
